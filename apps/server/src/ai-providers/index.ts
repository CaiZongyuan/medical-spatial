import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ALGORITHM_SUBMIT_OP_ID,
  AlgorithmSubmitResultOutputSchema,
  type AiBackendOption,
  type AiModelCatalogEntry,
  type AiModelConfig,
  type AiPrepareWeightsOutput,
  type AiProviderBackendId,
  type AiProviderDescriptor,
  type AiRunSegmentationOutput,
  type AiRuntimeSummary,
  type ArtifactRef,
  type AuthPrincipal,
  type CoreMeasuredSegmentSummary,
  CtVolumePayloadSchema,
  NiftiVolumePayloadSchema,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SpatialReconstructOutputSchema,
  VolumePayloadSchema,
  type VoxelDtype,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type AiPlatformInspectResult,
  type AiPlatformPrepareWeightsRequest,
  type AiPlatformRunSegmentationRequest,
  type AiPlatformRuntimeAdapter,
  CoreStoreError,
  type OperationRegistry,
  type WorkspaceStore,
  DEFAULT_UPLOAD_MAX_BYTES,
  DEFAULT_UPLOAD_MAX_FILE_BYTES,
  DEFAULT_UPLOAD_MAX_FILES,
  createUploadSession,
  removeUploadSessionDir,
  stageUploadFileFromStream,
} from "@medical-spatial/core"
import type { AuthManager } from "../auth.js"
import {
  ExternalCliAiProviderAdapter,
  type ExternalCliAiProviderOptions,
} from "./external-cli-provider.js"
import {
  HttpInferenceAiProviderAdapter,
  type HttpInferenceAiProviderOptions,
} from "./http-inference-provider.js"
import {
  InteractivePromptAiProviderAdapter,
  type InteractivePromptAiProviderOptions,
} from "./interactive-prompt-provider.js"
import {
  AI_BACKEND_DEFAULTS,
  AI_MODEL_CATALOG,
  type AiModelCatalogSpec,
  type AiModelProviderAdapter,
  GpuConcurrencyMutex,
} from "./types.js"
import {
  UvPythonAiProviderAdapter,
  type UvPythonAiProviderOptions,
} from "./uv-python-provider.js"

export * from "./external-cli-provider.js"
export * from "./http-inference-provider.js"
export * from "./interactive-prompt-provider.js"
export * from "./types.js"
export * from "./uv-python-provider.js"

// Least-privilege child token scope for AI execution — NEVER REVIEW_APPROVE, REVIEW_REJECT, WORKSPACE_ADMIN, PROJECT_WRITE, or ARTIFACT_EXPORT!
export const AI_WORKER_CHILD_PERMISSIONS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
] as const

const AI_CHILD_TOKEN_TTL_MS = 30 * 60 * 1000

export class AiModelProviderRegistry {
  private readonly providers = new Map<string, AiModelProviderAdapter>()
  private readonly backendToProvider = new Map<
    AiProviderBackendId,
    AiModelProviderAdapter
  >()

  register(adapter: AiModelProviderAdapter): this {
    this.providers.set(adapter.id, adapter)
    for (const backend of adapter.supportedBackends) {
      this.backendToProvider.set(backend, adapter)
    }
    return this
  }

  getById(id: string): AiModelProviderAdapter | undefined {
    return this.providers.get(id)
  }

  getByBackend(backend: AiProviderBackendId): AiModelProviderAdapter | undefined {
    return this.backendToProvider.get(backend)
  }

  listAll(): AiModelProviderAdapter[] {
    return [...this.providers.values()]
  }

  async closeAll(): Promise<void> {
    for (const p of this.providers.values()) {
      await p.close?.()
    }
  }
}

export interface AiRuntimeCoordinatorOptions {
  readonly authManager: AuthManager
  readonly getOperationRegistry: () => OperationRegistry
  readonly uvProviderOptions?: UvPythonAiProviderOptions
  readonly httpProviderOptions?: HttpInferenceAiProviderOptions
  readonly externalCliProviderOptions?: ExternalCliAiProviderOptions
  readonly interactivePromptProviderOptions?: InteractivePromptAiProviderOptions
  readonly nowMs?: () => number
  readonly onChildTokenIssued?: (issued: {
    readonly token: string
    readonly principal: AuthPrincipal
  }) => void
}

function loadVolumeBinaryForAi(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: ArtifactRef,
): {
  readonly regularGrid: RegularGrid
  readonly volumePath: string
  readonly volumeDigestSha256: string
  readonly dtype: VoxelDtype
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly sliceRescale?: ReadonlyArray<{
    readonly zIndex: number
    readonly slope: number
    readonly intercept: number
  }>
} {
  const rev = store.getRevision(volumeRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Volume revision ${volumeRef.id}@${volumeRef.revision} does not exist.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Volume ${volumeRef.id}@${volumeRef.revision} does not belong to project "${projectId}".`,
      { details: { projectId, artifactId: volumeRef.id } },
    )
  }
  if (rev.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${volumeRef.id}@${volumeRef.revision} has kind "${rev.kind}", expected "volume".`,
    )
  }

  let regularGrid: RegularGrid
  let computeAssetId: string | undefined
  let volumeDigestSha256: string | undefined
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined
  let sliceRescale:
    | Array<{ zIndex: number; slope: number; intercept: number }>
    | undefined

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) {
    regularGrid = ctParsed.data.regularGrid
    computeAssetId = ctParsed.data.computeAssetId
    volumeDigestSha256 = ctParsed.data.ctRawBinarySha256
    rescaleSlope = ctParsed.data.rescaleSlope
    rescaleIntercept = ctParsed.data.rescaleIntercept
    sliceRescale = ctParsed.data.sliceRescale.map((s) => ({
      zIndex: s.zIndex,
      slope: s.slope,
      intercept: s.intercept,
    }))
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiParsed.success) {
      regularGrid = niftiParsed.data.regularGrid
      computeAssetId = niftiParsed.data.computeAssetId
      volumeDigestSha256 = niftiParsed.data.rawBinarySha256
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
    } else {
      const volParsed = VolumePayloadSchema.safeParse(rev.payload)
      if (!volParsed.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${volumeRef.id}@${volumeRef.revision} payload failed schema validation.`,
        )
      }
      regularGrid = volParsed.data.grid
      const binding =
        rev.assetBindings.find((b) => b.role === "volume-data") ??
        rev.assetBindings[0]
      computeAssetId = binding?.asset.assetId ?? rev.assets[0]?.assetId
      rescaleSlope = volParsed.data.rescaleSlope
      rescaleIntercept = volParsed.data.rescaleIntercept
    }
  }

  if (!computeAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} has no compute binary asset.`,
    )
  }
  const diskInfo = store.getAssetDiskPath(computeAssetId)
  if (!diskInfo || !existsSync(diskInfo.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} binary asset is missing from storage.`,
    )
  }

  return {
    regularGrid,
    volumePath: diskInfo.diskPath,
    volumeDigestSha256: volumeDigestSha256 ?? diskInfo.asset.sha256,
    dtype: regularGrid.dtype,
    rescaleSlope,
    rescaleIntercept,
    sliceRescale,
  }
}

async function waitForSubJob(params: {
  readonly store: WorkspaceStore
  readonly registry: OperationRegistry
  readonly workspaceId: string
  readonly principal: AuthPrincipal
  readonly jobId: string
  readonly signal: AbortSignal
}) {
  const { store, registry, workspaceId, principal, jobId, signal } = params
  const requestCancel = () => {
    try {
      const latest = store.getJob(jobId)
      if (
        latest &&
        (latest.status === "queued" ||
          latest.status === "running" ||
          latest.status === "validating")
      ) {
        registry.cancelJob({ principal, jobId, workspaceId })
      }
    } catch {
      // ignore if already terminal or closed
    }
  }

  if (signal.aborted) {
    requestCancel()
    await registry.waitForJob(jobId)
    throw new CoreStoreError("CANCELLED", `Sub-job "${jobId}" was cancelled.`)
  }

  signal.addEventListener("abort", requestCancel, { once: true })
  try {
    await registry.waitForJob(jobId)
    const finalJob = store.getJob(jobId)
    if (!finalJob) {
      throw new CoreStoreError("INTERNAL_ERROR", `Sub-job "${jobId}" vanished.`)
    }
    if (finalJob.status === "cancelled" || signal.aborted) {
      throw new CoreStoreError("CANCELLED", `Sub-job "${jobId}" was cancelled.`)
    }
    if (finalJob.status === "failed") {
      throw new CoreStoreError(
        (finalJob.error?.code as CoreStoreError["code"]) ?? "WORKER_FAILED",
        finalJob.error?.message ?? `Sub-job "${jobId}" failed.`,
        {
          retryable: Boolean(finalJob.error?.retryable),
          details: finalJob.error?.details,
          suggestions: finalJob.error?.suggestions,
        },
      )
    }
    return finalJob
  } finally {
    signal.removeEventListener("abort", requestCancel)
  }
}

const AI_UPLOAD_MAX_FILE_CEILING_BYTES = 2 * 1024 * 1024 * 1024
const AI_UPLOAD_MAX_TOTAL_CEILING_BYTES = 8 * 1024 * 1024 * 1024

export function computeAiMaskUploadLimits(
  segments: ReadonlyArray<{
    readonly empty?: boolean
    readonly voxelCount?: number
    readonly maskFilePath?: string | null
    readonly dimensionsXYZ: readonly [number, number, number]
  }>,
  resultMode: string,
): { readonly maxFileBytes: number; readonly maxBytes: number; readonly maxFiles: number } {
  let maxMaskBytes = 0
  let totalMaskBytes = 0
  for (const seg of segments) {
    let bytes = 0
    if (!seg.empty && seg.maskFilePath && existsSync(seg.maskFilePath)) {
      bytes = statSync(seg.maskFilePath).size
    } else if (resultMode === "local-mask-draft" || resultMode === "derived-segmentation") {
      const [sx, sy, sz] = seg.dimensionsXYZ
      bytes = Math.max(0, sx * sy * sz)
    }
    if (bytes > maxMaskBytes) maxMaskBytes = bytes
    totalMaskBytes += bytes
  }
  const maxFileBytes = Math.min(
    AI_UPLOAD_MAX_FILE_CEILING_BYTES,
    Math.max(DEFAULT_UPLOAD_MAX_FILE_BYTES, maxMaskBytes),
  )
  const maxBytes = Math.min(
    AI_UPLOAD_MAX_TOTAL_CEILING_BYTES,
    Math.max(DEFAULT_UPLOAD_MAX_BYTES, totalMaskBytes, maxFileBytes),
  )
  const maxFiles = Math.max(DEFAULT_UPLOAD_MAX_FILES, segments.length + 4)
  return { maxFileBytes, maxBytes, maxFiles }
}
export class AiRuntimeCoordinator implements AiPlatformRuntimeAdapter {
  readonly providerRegistry: AiModelProviderRegistry
  readonly gpuMutex = new GpuConcurrencyMutex()
  private readonly authManager: AuthManager
  private readonly getOperationRegistry: () => OperationRegistry
  private readonly nowMs: () => number
  private readonly onChildTokenIssued?: AiRuntimeCoordinatorOptions["onChildTokenIssued"]

  constructor(options: AiRuntimeCoordinatorOptions) {
    this.authManager = options.authManager
    this.getOperationRegistry = options.getOperationRegistry
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onChildTokenIssued = options.onChildTokenIssued

    this.providerRegistry = new AiModelProviderRegistry()
      .register(new UvPythonAiProviderAdapter(options.uvProviderOptions))
      .register(new HttpInferenceAiProviderAdapter(options.httpProviderOptions))
      .register(
        new ExternalCliAiProviderAdapter(options.externalCliProviderOptions),
      )
      .register(
        new InteractivePromptAiProviderAdapter(
          options.interactivePromptProviderOptions,
        ),
      )
  }

  resolveModelSpec(
    modelIdOrAlias: string,
    config: AiModelConfig,
  ): { readonly spec: AiModelCatalogSpec; readonly displayName: string } {
    const raw = modelIdOrAlias.trim()
    const direct = AI_MODEL_CATALOG.find((s) => s.id === raw)
    if (direct) {
      return {
        spec: direct,
        displayName: config.modelPresets[direct.id]?.displayName || direct.defaultLabel,
      }
    }
    const lower = raw.toLowerCase()
    for (const s of AI_MODEL_CATALOG) {
      const alias = config.modelPresets[s.id]?.displayName?.trim()
      if (
        (alias && alias.toLowerCase() === lower) ||
        s.defaultLabel.toLowerCase() === lower
      ) {
        return { spec: s, displayName: alias || s.defaultLabel }
      }
    }
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      sanitizePublicMessage(
        `Unknown AI modelId or alias "${raw}".`,
        "Unknown AI modelId or alias.",
      ),
      { details: { field: "modelId" } },
    )
  }

  async inspectModels(params: {
    readonly workspaceId: string
    readonly config: AiModelConfig
    readonly includeDisabled: boolean
  }): Promise<AiPlatformInspectResult> {
    const { config, includeDisabled } = params
    this.gpuMutex.setLimit(config.gpuConcurrencyLimit)
    const availList = await Promise.all(
      this.providerRegistry
        .listAll()
        .map((adapter) => adapter.inspectAvailability(config)),
    )

    const availById = new Map(availList.map((a) => [a.descriptor.id, a]))
    const uvAvail = availById.get("uv-python")

    const runtime: AiRuntimeSummary = {
      torchInstalled: uvAvail?.torchInstalled ?? false,
      totalsegmentatorInstalled: uvAvail?.totalsegmentatorInstalled ?? false,
      cudaAvailable: uvAvail?.cudaAvailable ?? false,
      gpuName: uvAvail?.gpuName ?? null,
      freeVramMb: uvAvail?.freeVramMb ?? null,
      totalVramMb: uvAvail?.totalVramMb ?? null,
      gpuConcurrencyLimit: config.gpuConcurrencyLimit,
      activeGpuJobs: this.gpuMutex.activeCount,
      queuedGpuJobs: this.gpuMutex.queuedCount,
      installAiHint:
        uvAvail?.installAiHint ?? "uv sync --directory engine/spatial --extra ai",
    }

    const providers: AiProviderDescriptor[] = availList.map((a) => a.descriptor)
    const backends: AiBackendOption[] = AI_BACKEND_DEFAULTS.map((b) => {
      const pAvail = availById.get(b.providerId)
      const available =
        b.id === "heuristic-smoke"
          ? true
          : b.id === "totalsegmentator"
            ? Boolean(uvAvail?.totalsegmentatorInstalled)
            : Boolean(pAvail?.descriptor.available)
      return {
        id: b.id,
        label: config.backendLabels[b.id] || b.defaultLabel,
        defaultLabel: b.defaultLabel,
        customLabel: config.backendLabels[b.id] ?? "",
        available,
        supportsPrompts: b.supportsPrompts,
        licenseBoundary: b.licenseBoundary,
      }
    })

    const models: AiModelCatalogEntry[] = AI_MODEL_CATALOG.map((spec) => {
      const preset = config.modelPresets[spec.id]
      const displayName = preset?.displayName || spec.defaultLabel
      const checks =
        uvAvail?.datasetChecksByModelId?.[spec.id] ??
        spec.requiredDatasets.map((d) => ({ ...d, ready: false, sha256: null }))
      const providerAvail = availById.get(spec.providerId)
      const isExternalCli = spec.providerId === "external-cli"
      const externalToolReady = Boolean(
        providerAvail?.configuredToolIds?.includes(spec.id),
      )
      // Composite weight check: ALL required datasets MUST be ready for uv-python;
      // external-cli tools have no bundled weights and rely on explicit operator configuration.
      const weightsReady = isExternalCli
        ? externalToolReady
        : checks.length > 0 && checks.every((c) => c.ready)
      const runtimeReady = isExternalCli
        ? externalToolReady
        : runtime.totalsegmentatorInstalled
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
        requiredDatasets: [...checks],
        outputs: [...spec.outputs],
        description: preset?.note || spec.description,
        license: spec.license,
        ...(spec.licenseUrl ? { licenseUrl: spec.licenseUrl } : {}),
        nonCommercial: spec.nonCommercial,
        estimatedSecondsGpu: spec.estimatedSecondsGpu,
        estimatedSecondsCpu: spec.estimatedSecondsCpu,
        vramRequiredMb: spec.vramRequiredMb,
        weightsReady,
        runtimeReady,
        providerId: spec.providerId,
      }
    }).filter((m) => includeDisabled || m.enabled)

    return { runtime, backends, providers, models }
  }

  async prepareWeights(
    request: AiPlatformPrepareWeightsRequest,
  ): Promise<AiPrepareWeightsOutput> {
    const { spec, displayName } = this.resolveModelSpec(
      request.input.modelId,
      request.config,
    )
    const provider = this.providerRegistry.getById(spec.providerId)
    if (!provider?.prepareWeights) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        `Provider "${spec.providerId}" does not support weight preparation.`,
      )
    }

    const res = await provider.prepareWeights({
      modelSpec: spec,
      verifyOnly: request.input.verifyOnly,
      config: request.config,
      signal: request.signal,
      reportProgress: request.reportProgress,
    })

    return {
      schemaVersion: SCHEMA_VERSION,
      workspaceId: request.workspaceId,
      modelId: spec.id,
      displayName,
      ready: res.ready,
      verifiedAt: new Date(this.nowMs()).toISOString(),
      weightsSha256: res.weightsSha256,
      datasets: [...res.datasets],
    }
  }

  async runSegmentation(
    request: AiPlatformRunSegmentationRequest,
  ): Promise<AiRunSegmentationOutput> {
    const { workspaceId, projectId, config, input, store, principal, signal } =
      request
    const { spec, displayName } = this.resolveModelSpec(input.modelId, config)
    const defaultBackendForModel: AiProviderBackendId =
      spec.providerId === "external-cli"
        ? "external-cli"
        : spec.providerId === "interactive-prompt"
          ? "interactive-prompt"
          : config.backend
    const backend: AiProviderBackendId = input.backend ?? defaultBackendForModel
    const device = input.device ?? config.device
    const autoReconstruct3d =
      input.autoReconstruct3d ?? config.autoReconstruct3d
    const provider = this.providerRegistry.getByBackend(backend)
    if (!provider) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        `No AI provider adapter is registered for backend "${backend}".`,
      )
    }
    if (
      (spec.providerId === "external-cli" ||
        spec.providerId === "interactive-prompt") &&
      provider.id !== spec.providerId
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Model "${spec.id}" requires provider "${spec.providerId}" and cannot run on backend "${backend}" (provider "${provider.id}").`,
        {
          details: {
            modelId: spec.id,
            expectedProviderId: spec.providerId,
            requestedBackend: backend,
            resolvedProviderId: provider.id,
          },
        },
      )
    }

    // Mint strictly scoped least-privilege single-project child token (NEVER REVIEW_APPROVE / WORKSPACE_ADMIN!)
    const issued = this.authManager.issueCredential({
      principal: {
        actorId: `ai-worker-child-${principal.actorId}`.slice(0, 128),
        actorType: "service",
        principalKind: "cli",
        allowedWorkspaces: [workspaceId],
        allowedProjects: [projectId],
        permissions: [...AI_WORKER_CHILD_PERMISSIONS],
        expiresAt: new Date(this.nowMs() + AI_CHILD_TOKEN_TTL_MS).toISOString(),
      },
    })
    this.onChildTokenIssued?.(issued)

    const stagingDir = mkdtempSync(join(tmpdir(), "ms-ai-seg-run-"))
    let releaseGpuSlot: (() => void) | null = null
    let internalUploadSessionId: string | null = null

    try {
      request.reportProgress({
        percent: 5,
        phase: "preparing",
        message: `正在准备体数据 ${input.volume.id}@${input.volume.revision}…`,
      })

      const loadedVol = loadVolumeBinaryForAi(store, projectId, input.volume)

      // Stage 2: Acquire GPU concurrency mutex (1-slot default, isolated from 2D interactive pool!)
      releaseGpuSlot = await this.gpuMutex.acquire(config.gpuConcurrencyLimit, {
        signal,
        onQueued: (pos) => {
          request.reportProgress({
            percent: 12,
            phase: "queued",
            message: `等待 GPU 推理槽位（队列第 ${pos} 位，并发上限 ${config.gpuConcurrencyLimit}）…`,
          })
        },
      })

      request.reportProgress({
        percent: 20,
        phase: "weights",
        message: `校验模型「${displayName}」权重并加载推理引擎（${backend}）…`,
      })

      // Stage 3: Execute provider adapter
      const providerResult = await provider.runSegmentation({
        modelSpec: spec,
        backend,
        device,
        fallbackToCpu: input.fallbackToCpu,
        config,
        volumePath: loadedVol.volumePath,
        regularGrid: loadedVol.regularGrid,
        volumeDtype: loadedVol.dtype,
        rescaleSlope: loadedVol.rescaleSlope,
        rescaleIntercept: loadedVol.rescaleIntercept,
        sliceRescale: loadedVol.sliceRescale,
        authorizedRoiIjk: input.authorizedRoiIjk,
        prompts: input.prompts,
        stagingDir,
        signal,
        reportProgress: (p) => {
          const scaled = Math.max(22, Math.min(76, Math.round(p.percent)))
          request.reportProgress({
            percent: scaled,
            phase: p.phase,
            ...(p.message ? { message: p.message } : {}),
          })
        },
      })

      // Release GPU mutex immediately once inference finishes (before Core upload/3D!)
      releaseGpuSlot()
      releaseGpuSlot = null

      if (signal.aborted) {
        throw new CoreStoreError("CANCELLED", "AI segmentation cancelled before publish.")
      }

      // Stage 4: Publish masks atomically via Core `algorithm.submitResult` using least-privilege child principal!
      request.reportProgress({
        percent: 78,
        phase: "publishing",
        message: "正在通过 Core algorithm.submitResult 原子提交候选分割…",
      })

      const registry = this.getOperationRegistry()
      const uploadLimits = computeAiMaskUploadLimits(
        providerResult.segments,
        input.resultMode,
      )
      const uploadSession = createUploadSession(store, {
        projectId,
        actorId: issued.principal.actorId,
        limits: uploadLimits,
      })
      internalUploadSessionId = uploadSession.uploadSessionId

      const stageMaskUpload = async (fileName: string, bytes: Uint8Array) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes)
            controller.close()
          },
        })
        const staged = await stageUploadFileFromStream(store, {
          uploadSessionId: uploadSession.uploadSessionId,
          fileName,
          mediaType: "application/octet-stream",
          stream,
          expectedContentLength: bytes.byteLength,
        })
        return {
          uploadSessionId: uploadSession.uploadSessionId,
          fileName: staged.file.fileName,
          expectedSha256: staged.file.sha256,
          expectedByteLength: staged.file.byteLength,
        }
      }

      const readSegmentBytesOrZeros = (seg: (typeof providerResult.segments)[number]) => {
        if (!seg.empty && seg.maskFilePath) {
          return new Uint8Array(readFileSync(seg.maskFilePath))
        }
        const [sx, sy, sz] = seg.dimensionsXYZ
        const segVoxelCount = Math.max(0, sx * sy * sz)
        return new Uint8Array(segVoxelCount)
      }

      const baseIdempotency = `ai-submit-${request.jobId ?? `${this.nowMs()}`}`
      const candidateName = input.name?.trim() || `AI · ${displayName}`
      const declaredAlgorithm = {
        algorithmName: providerResult.algorithmName,
        algorithmVersion: providerResult.modelVersion,
        environment: `${provider.kind}:${backend}`,
        modelId: providerResult.modelId,
        modelVersion: providerResult.modelVersion,
        ...(providerResult.weightsSha256
          ? { weightsSha256: providerResult.weightsSha256 }
          : {}),
        device: providerResult.deviceUsed,
        durationMs: providerResult.durationMs,
        parameters: providerResult.parameters ?? { backend, device: providerResult.deviceUsed },
      }
      const sharedSubmitBase = {
        declaredAlgorithm,
        targetGrid: loadedVol.regularGrid,
        ...(input.authorizedRoiIjk
          ? { authorizedRoiIjk: input.authorizedRoiIjk }
          : {}),
        name: candidateName,
      }

      let submitInput: Record<string, unknown>

      if (input.resultMode === "local-mask-draft" || input.resultMode === "derived-segmentation") {
        const chosen =
          (input.targetSegmentId
            ? providerResult.segments.find((s) => s.segmentId === input.targetSegmentId)
            : undefined) ?? providerResult.segments[0]
        if (!chosen) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            `AI provider returned zero segment entries for ${input.resultMode}.`,
          )
        }
        const upload = await stageMaskUpload(
          chosen.fileName ?? `${input.targetSegmentId ?? chosen.segmentId}.u8.bin`,
          readSegmentBytesOrZeros(chosen),
        )
        submitInput =
          input.resultMode === "local-mask-draft"
            ? {
                ...sharedSubmitBase,
                resultType: "local-mask-draft",
                upload,
                declaredInputs: {
                  sourceVolume: input.volume,
                  sourceVolumeDigestSha256: loadedVol.volumeDigestSha256,
                  sourceSegmentation: input.expectedHead,
                },
                maskPayload: {
                  format: "raw-u8",
                  dtype: "uint8",
                  dimensionsXYZ: [...chosen.dimensionsXYZ],
                  offsetIjk: [...chosen.offsetIjk],
                  targetSegmentId: input.targetSegmentId!,
                  draftId: input.draftId!,
                  expectedHead: input.expectedHead!,
                },
              }
            : {
                ...sharedSubmitBase,
                resultType: "derived-segmentation",
                upload,
                declaredInputs: {
                  sourceVolume: input.volume,
                  sourceVolumeDigestSha256: loadedVol.volumeDigestSha256,
                },
                maskPayload: {
                  format: "raw-u8",
                  dtype: "uint8",
                  dimensionsXYZ: [...chosen.dimensionsXYZ],
                  offsetIjk: [...chosen.offsetIjk],
                  targetSegmentId: chosen.segmentId,
                  targetSegmentLabel: chosen.label,
                  targetSegmentNumber: chosen.segmentNumber,
                },
              }
      } else {
        // Default: Multi-segment atomic `derived-segmentation-set` (1..64 segments + legal empty predictions!)
        const segEntries: Array<Record<string, unknown>> = []
        for (const seg of providerResult.segments) {
          if (seg.empty || !seg.maskFilePath || seg.voxelCount === 0) {
            segEntries.push({
              targetSegmentId: seg.segmentId,
              targetSegmentNumber: seg.segmentNumber,
              targetSegmentLabel: seg.label,
              empty: true,
            })
          } else {
            const upload = await stageMaskUpload(
              seg.fileName ?? `${seg.segmentId}.u8.bin`,
              new Uint8Array(readFileSync(seg.maskFilePath)),
            )
            segEntries.push({
              targetSegmentId: seg.segmentId,
              targetSegmentNumber: seg.segmentNumber,
              targetSegmentLabel: seg.label,
              empty: false,
              upload,
              format: "raw-u8",
              dtype: "uint8",
              dimensionsXYZ: [...seg.dimensionsXYZ],
              offsetIjk: [...seg.offsetIjk],
            })
          }
        }
        submitInput = {
          ...sharedSubmitBase,
          resultType: "derived-segmentation-set",
          declaredInputs: {
            sourceVolume: input.volume,
            sourceVolumeDigestSha256: loadedVol.volumeDigestSha256,
          },
          maskSetPayload: {
            segments: segEntries,
          },
        }
      }

      const submitExec = await registry.execute({
        operationId: ALGORITHM_SUBMIT_OP_ID,
        workspaceId,
        projectId,
        principal: issued.principal,
        idempotencyKey: baseIdempotency,
        input: submitInput,
      })
      if (submitExec.kind !== "job") {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Expected async job from algorithm.submitResult.",
        )
      }

      const submitJob = await waitForSubJob({
        store,
        registry,
        workspaceId,
        principal: issued.principal,
        jobId: submitExec.job.jobId,
        signal,
      })
      const submitOut = AlgorithmSubmitResultOutputSchema.parse(submitJob.result)
      const segRef = submitOut.segmentation!
      const measuredSummaries: CoreMeasuredSegmentSummary[] =
        submitOut.externalAlgorithmProvenance.coreMeasured.segmentSummaries ?? []
      const nonEmptySegments = measuredSummaries.filter(
        (s) => !s.empty && s.voxelCount > 0,
      )
      const finalPredictionStatus =
        submitOut.predictionStatus ??
        submitOut.externalAlgorithmProvenance.coreMeasured.predictionStatus ??
        providerResult.predictionStatus

      // Stage 5: Optional automatic 3D VTK surface reconstruction for non-empty segments
      const surfaceRefs: ArtifactRef[] = []
      if (autoReconstruct3d && nonEmptySegments.length > 0 && !signal.aborted) {
        request.reportProgress({
          percent: 88,
          phase: "reconstructing",
          message: `正在为 ${nonEmptySegments.length} 个非空结构重建正式 3D 表面…`,
        })
        for (let i = 0; i < nonEmptySegments.length; i += 1) {
          if (signal.aborted) break
          const seg = nonEmptySegments[i]!
          try {
            const reconExec = await registry.execute({
              operationId: "spatial.reconstruct",
              workspaceId,
              projectId,
              principal: issued.principal,
              idempotencyKey: `${baseIdempotency}-recon-${seg.segmentId}`,
              input: {
                segmentation: segRef,
                segmentId: seg.segmentId,
                meshRole: "formal",
              },
            })
            if (reconExec.kind === "job") {
              const reconJob = await waitForSubJob({
                store,
                registry,
                workspaceId,
                principal: issued.principal,
                jobId: reconExec.job.jobId,
                signal,
              })
              const reconOut = SpatialReconstructOutputSchema.parse(
                reconJob.result,
              )
              surfaceRefs.push(reconOut.mesh)
            }
          } catch {
            // Keep candidate segmentation committed even if an individual 3D surface fails
          }
        }
      }

      // Optional ResearchRun linkage (best-effort audit event when runId is supplied)
      if (input.runId) {
        try {
          await registry.execute({
            operationId: "run.recordStep",
            workspaceId,
            projectId,
            principal,
            idempotencyKey: `${baseIdempotency}-run-step`,
            input: {
              runId: input.runId,
              stepId: `ai-seg-${request.jobId ?? this.nowMs()}`,
              operationId: "ai.runSegmentation",
              stepStatus: "succeeded",
              inputs: [input.volume],
              outputs: [segRef, ...surfaceRefs],
              params: {
                modelId: spec.id,
                backend,
                deviceUsed: providerResult.deviceUsed,
                predictionStatus: finalPredictionStatus,
              },
              ...(request.jobId ? { jobId: request.jobId } : {}),
              durationMs: Math.round(providerResult.durationMs),
            },
          })
        } catch {
          // Do not discard a committed segmentation if optional run logging fails
        }
      }

      request.reportProgress({
        percent: 98,
        phase: "done",
        message:
          finalPredictionStatus === "empty"
            ? `「${displayName}」已完成（未检出前景结构，已记录合法空预测来源）。`
            : `「${displayName}」推理完成（${nonEmptySegments.length}/${measuredSummaries.length} 非空结构）。`,
      })

      return {
        schemaVersion: SCHEMA_VERSION,
        workspaceId,
        projectId,
        volume: input.volume,
        modelId: spec.id,
        displayName,
        backend,
        providerId: provider.id,
        deviceUsed: providerResult.deviceUsed,
        fellBackToCpu: providerResult.fellBackToCpu,
        durationMs: providerResult.durationMs,
        resultMode: input.resultMode,
        predictionStatus: finalPredictionStatus,
        segmentation: segRef,
        draftId: submitOut.draft?.draftId ?? input.draftId ?? null,
        submitJobId: submitJob.jobId,
        segmentCount: measuredSummaries.length,
        nonEmptySegmentCount: nonEmptySegments.length,
        emptySegmentCount: measuredSummaries.length - nonEmptySegments.length,
        segments: measuredSummaries,
        surfaceRefs,
        runId: input.runId ?? null,
      }
    } finally {
      releaseGpuSlot?.()
      this.authManager.revokeToken(issued.token)
      if (internalUploadSessionId) {
        removeUploadSessionDir(store.paths.rootDir, internalUploadSessionId)
      }
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {
        // ignore temp cleanup error
      }
    }
  }

  async close(): Promise<void> {
    await this.providerRegistry.closeAll()
  }
}
