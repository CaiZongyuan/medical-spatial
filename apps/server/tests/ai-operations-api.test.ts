import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  AiListModelsOutputSchema,
  AiPrepareWeightsOutputSchema,
  AiRunSegmentationOutputSchema,
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CoreStoreError,
  WorkspaceStore,
  createUploadSession,
  removeUploadSessionDir,
  stageUploadFileFromStream,
} from "@medical-spatial/core"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  AI_MODEL_CATALOG,
  computeAiMaskUploadLimits,
  GpuConcurrencyMutex,
  HttpInferenceAiProviderAdapter,
  UvPythonAiProviderAdapter,
  type UvPythonAiProviderOptions,
} from "../src/ai-providers/index.js"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

function makeCtGrid(frameId = "frame-b5-api-lps") {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      schemaVersion: SCHEMA_VERSION,
      kind: "patient" as const,
      frameId,
      dicomFrameOfReferenceUID: "1.2.840.10008.99.5.100",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [8, 8, 4] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

/**
 * 8x8x4 int16 volume containing:
 * - liver parenchyma (75 HU)
 * - vessels (220 HU)
 * - focal lesion (10 HU)
 */
function makeMultiTissueCtBytes(): Uint8Array {
  const total = 8 * 8 * 4
  const arr = new Int16Array(total)
  arr.fill(-950)
  for (let z = 1; z <= 2; z += 1) {
    for (let y = 1; y <= 6; y += 1) {
      for (let x = 1; x <= 6; x += 1) {
        const idx = x + 8 * (y + 8 * z)
        arr[idx] = 75 // liver
      }
    }
    // vessels
    arr[2 + 8 * (2 + 8 * z)] = 220
    arr[3 + 8 * (2 + 8 * z)] = 220
    // lesion
    arr[5 + 8 * (5 + 8 * z)] = 10
    arr[5 + 8 * (6 + 8 * z)] = 10
  }
  return new Uint8Array(arr.buffer)
}

/**
 * 8x8x4 int16 volume with ZERO lesion/liver/vessel voxels (simulates case0007 legal 0-voxel prediction).
 */
function makeEmptyCase0007CtBytes(): Uint8Array {
  const arr = new Int16Array(8 * 8 * 4)
  arr.fill(-950)
  return new Uint8Array(arr.buffer)
}

describe("Phase 2 / B5 Specialized Medical AI Platform Core Operations, Providers, GPU Mutex & CLI", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function startAiService(options?: {
    weightsRootDir?: string
    runAdapterOverride?: UvPythonAiProviderOptions["runAdapterOverride"]
    prepareWeightsOverride?: UvPythonAiProviderOptions["prepareWeightsOverride"]
    onChildTokenIssued?: (issued: {
      readonly token: string
      readonly principal: AuthPrincipal
    }) => void
  }) {
    const wsDir = mkdtempSync(join(tmpdir(), "ms-b5-ai-ws-"))
    const weightsDir =
      options?.weightsRootDir ?? mkdtempSync(join(tmpdir(), "ms-b5-weights-"))

    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: "ws-b5-ai",
      hostName: "b5-test-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      caseRoots: [],
      aiRuntimeOptions: {
        onChildTokenIssued: options?.onChildTokenIssued,
        uvProviderOptions: {
          weightsRootDir: weightsDir,
          probeGpu: () => ({
            gpuName: "NVIDIA RTX 4090 (Test Probe)",
            freeVramMb: 18432,
            totalVramMb: 24576,
          }),
          ...(options?.runAdapterOverride
            ? { runAdapterOverride: options.runAdapterOverride }
            : {}),
          ...(options?.prepareWeightsOverride
            ? { prepareWeightsOverride: options.prepareWeightsOverride }
            : {}),
        },
      },
      initialCredentials: [
        {
          principal: {
            actorId: "clinician-admin",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b5-ai"],
            allowedProjects: ["proj-liver"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "readonly-viewer",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b5-ai"],
            allowedProjects: ["proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "comment-grant-agent",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: ["ws-b5-ai"],
            allowedProjects: ["proj-liver"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
            ],
            commentGrantId: "grant-test-1",
          },
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }

    const store = svc.workspaceRegistry.getMountedWorkspace("ws-b5-ai").store
    store.createProject({ projectId: "proj-liver", name: "Liver AI Study" })
    store.createProject({ projectId: "proj-other", name: "Unauthorized Study" })

    const volMulti = store.putVolume({
      projectId: "proj-liver",
      artifactId: "vol-liver-ct",
      name: "Liver CT Multi-Tissue",
      actorId: "clinician-admin",
      idempotencyKey: "put-vol-liver-ct",
      grid: makeCtGrid(),
      bytes: makeMultiTissueCtBytes(),
    })
    const volEmpty = store.putVolume({
      projectId: "proj-liver",
      artifactId: "vol-case0007",
      name: "Case0007 Zero-Lesion CT",
      actorId: "clinician-admin",
      idempotencyKey: "put-vol-case0007",
      grid: makeCtGrid("frame-case0007-lps"),
      bytes: makeEmptyCase0007CtBytes(),
    })

    cleanups.push(async () => {
      await svc.stop()
      rmSync(wsDir, { recursive: true, force: true })
      if (!options?.weightsRootDir) {
        rmSync(weightsDir, { recursive: true, force: true })
      }
    })

    return {
      svc,
      store,
      weightsDir,
      baseUrl: svc.baseUrl,
      adminToken: svc.issuedCredentials[0]!.token,
      readOnlyToken: svc.issuedCredentials[1]!.token,
      grantToken: svc.issuedCredentials[2]!.token,
      volMultiRef: {
        id: volMulti.revision.id,
        revision: volMulti.revision.revision,
      },
      volEmptyRef: {
        id: volEmpty.revision.id,
        revision: volEmpty.revision.revision,
      },
    }
  }

  it("exposes Dataset 591, enforces composite full-dataset weight checks, persists ai.configureModels in SQLite v12 with RBAC, leaks 0 paths, and passes CLI medical ai list-models --json", async () => {
    const weightsDir = mkdtempSync(join(tmpdir(), "ms-b5-composite-weights-"))
    cleanups.push(() => rmSync(weightsDir, { recursive: true, force: true }))

    // Seed ONLY Dataset 297 initially: total_fast should be ready, while liver_fast (297+008) & liver_segments (297+008+570) MUST be false!
    mkdirSync(
      join(weightsDir, "Dataset297_TotalSegmentator_total_3mm_1559subj", "fold_0"),
      { recursive: true },
    )
    writeFileSync(
      join(
        weightsDir,
        "Dataset297_TotalSegmentator_total_3mm_1559subj",
        "fold_0",
        "checkpoint_final.pth",
      ),
      "stub-297",
    )

    const { baseUrl, adminToken, readOnlyToken, grantToken } =
      await startAiService({ weightsRootDir: weightsDir })

    const adminSdk = createClient({
      baseUrl,
      token: adminToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })
    const readOnlySdk = createClient({
      baseUrl,
      token: readOnlyToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })
    const grantSdk = createClient({
      baseUrl,
      token: grantToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })

    // 1. ai.listModels verifies Dataset 591, composite dataset checks, GPU VRAM, license tags, 0 local paths
    const listed1 = await adminSdk.ai.listModels()
    AiListModelsOutputSchema.parse(listed1)
    expect(containsLocalFilesystemPath(JSON.stringify(listed1))).toBe(false)
    expect(listed1.runtime.gpuName).toBe("NVIDIA RTX 4090 (Test Probe)")
    expect(listed1.runtime.freeVramMb).toBe(18432)
    expect(listed1.providers.some((p) => p.id === "external-cli" && !p.bundled)).toBe(true)
    expect(listed1.providers.some((p) => p.id === "interactive-prompt" && p.supportsPrompts)).toBe(true)

    const m591 = listed1.models.find((m) => m.id === "liver_lesions")
    expect(m591).toBeDefined()
    expect(m591?.taskId).toBe(591)
    expect(m591?.weightsReady).toBe(false)
    expect(listed1.models.find((m) => m.id === "total_fast")?.weightsReady).toBe(true)
    expect(listed1.models.find((m) => m.id === "liver_fast")?.weightsReady).toBe(false)
    expect(listed1.models.find((m) => m.id === "liver_segments")?.weightsReady).toBe(false)
    expect(listed1.models.find((m) => m.id === "liver_segments")?.nonCommercial).toBe(true)

    // Add Dataset 008 + Dataset 591 -> liver_fast (297+008) & liver_lesions (591) turn ready, liver_segments still waits for 570!
    mkdirSync(join(weightsDir, "Dataset008_HepaticVessel", "fold_0"), { recursive: true })
    writeFileSync(join(weightsDir, "Dataset008_HepaticVessel", "fold_0", "checkpoint_final.pth"), "stub-008")
    mkdirSync(join(weightsDir, "Dataset591_liver_lesions", "fold_0"), { recursive: true })
    writeFileSync(join(weightsDir, "Dataset591_liver_lesions", "fold_0", "checkpoint_final.pth"), "stub-591")

    const listed2 = await adminSdk.ai.listModels()
    expect(listed2.models.find((m) => m.id === "liver_vessels")?.weightsReady).toBe(true)
    expect(listed2.models.find((m) => m.id === "liver_lesions")?.weightsReady).toBe(true)
    expect(listed2.models.find((m) => m.id === "liver_fast")?.weightsReady).toBe(true)
    expect(listed2.models.find((m) => m.id === "liver_segments")?.weightsReady).toBe(false)

    // 2. ai.configureModels persists into SQLite v12 and enforces RBAC (rejects read-only & comment-grant tokens)
    await expect(
      readOnlySdk.ai.configureModels({ defaultModelId: "liver_lesions" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })
    await expect(
      grantSdk.ai.configureModels({ defaultModelId: "liver_lesions" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    const configured = await adminSdk.ai.configureModels({
      defaultModelId: "liver_lesions",
      backend: "heuristic-smoke",
      device: "cpu",
      gpuConcurrencyLimit: 2,
      modelPresets: {
        liver_lesions: {
          displayName: "肝脏小病灶 591",
          enabled: true,
          note: "专检转移灶",
        },
      },
    })
    expect(configured.config.defaultModelId).toBe("liver_lesions")
    expect(configured.config.gpuConcurrencyLimit).toBe(2)
    expect(
      configured.models.find((m) => m.id === "liver_lesions")?.displayName,
    ).toBe("肝脏小病灶 591")

    // 3. CLI `medical ai list-models --json` returns Dataset 591 + persisted SQLite config with zero local path leaks
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_DIST_PATH,
        "ai",
        "list-models",
        "--workspace",
        "ws-b5-ai",
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        timeout: 25_000,
        env: {
          ...process.env,
          MS_SERVICE_URL: baseUrl,
          MS_TOKEN: adminToken,
        },
      },
    )
    expect(containsLocalFilesystemPath(stdout)).toBe(false)
    const cliParsed = JSON.parse(stdout) as {
      ok: boolean
      operationId: string
      data: ReturnType<typeof AiListModelsOutputSchema.parse>
    }
    expect(cliParsed.ok).toBe(true)
    expect(cliParsed.operationId).toBe("ai.listModels")
    expect(cliParsed.data.config.defaultModelId).toBe("liver_lesions")
    expect(cliParsed.data.models.some((m) => m.id === "liver_lesions" && m.weightsReady)).toBe(true)

    // 4. Verify HTTP provider host allowlist policy rejects arbitrary remote host
    const httpProvider = new HttpInferenceAiProviderAdapter()
    expect(() =>
      httpProvider.validateEndpointPolicy("https://evil.example.com/v1"),
    ).toThrowError(CoreStoreError)
    expect(() =>
      httpProvider.validateEndpointPolicy("http://127.0.0.1:43999/v1"),
    ).not.toThrow()
  }, 45_000)

  it("runs real heuristic-smoke multi-segment ai.runSegmentation, legal 0-voxel empty case0007 prediction, least-privilege child tokens, and enforces 403 RBAC", async () => {
    const issuedChildren: Array<{ token: string; principal: AuthPrincipal }> = []
    const {
      baseUrl,
      adminToken,
      readOnlyToken,
      volMultiRef,
      volEmptyRef,
    } = await startAiService({
      onChildTokenIssued: (issued) => issuedChildren.push(issued),
    })

    const adminSdk = createClient({
      baseUrl,
      token: adminToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })
    const readOnlySdk = createClient({
      baseUrl,
      token: readOnlyToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })

    // 1. Unauthorized project & read-only principal MUST fail closed with 403
    await expect(
      adminSdk.ai.runSegmentation(
        {
          volume: volMultiRef,
          modelId: "liver_fast",
          backend: "heuristic-smoke",
          device: "cpu",
          fallbackToCpu: false,
          resultMode: "derived-segmentation-set",
          configKey: "default",
        },
        { projectId: "proj-other" },
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    await expect(
      readOnlySdk.ai.runSegmentation({
        volume: volMultiRef,
        modelId: "liver_fast",
        backend: "heuristic-smoke",
        device: "cpu",
        fallbackToCpu: false,
        resultMode: "derived-segmentation-set",
        configKey: "default",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // 2. Real Python adapter + real Python Spatial Worker multi-segment submission (`liver_fast` -> 3 segments)
    const multiHandle = await adminSdk.ai.runSegmentation({
      volume: volMultiRef,
      modelId: "liver_fast",
      backend: "heuristic-smoke",
      device: "cpu",
      fallbackToCpu: false,
      resultMode: "derived-segmentation-set",
      autoReconstruct3d: false,
      configKey: "default",
    })
    const multiDone = await multiHandle.waitForResult({ pollIntervalMs: 30 })
    const multiOut = AiRunSegmentationOutputSchema.parse(multiDone.output)

    expect(multiOut.predictionStatus).toBe("ok")
    expect(multiOut.segmentCount).toBe(3)
    expect(multiOut.nonEmptySegmentCount).toBe(3)
    expect(multiOut.emptySegmentCount).toBe(0)
    expect(multiOut.segments.map((s) => s.segmentId)).toEqual([
      "pred-liver",
      "pred-vessels",
      "pred-tumor",
    ])
    expect(containsLocalFilesystemPath(JSON.stringify(multiOut))).toBe(false)

    // Verify strictly scoped least-privilege child token (NEVER REVIEW_APPROVE / WORKSPACE_ADMIN / PROJECT_WRITE)
    expect(issuedChildren.length).toBeGreaterThanOrEqual(1)
    const childPrincipal = issuedChildren[0]!.principal
    expect(childPrincipal.allowedProjects).toEqual(["proj-liver"])
    expect(childPrincipal.permissions).not.toContain(SERVICE_PERMISSIONS.REVIEW_APPROVE)
    expect(childPrincipal.permissions).not.toContain(SERVICE_PERMISSIONS.REVIEW_REJECT)
    expect(childPrincipal.permissions).not.toContain(SERVICE_PERMISSIONS.WORKSPACE_ADMIN)
    expect(childPrincipal.permissions).not.toContain(SERVICE_PERMISSIONS.PROJECT_WRITE)

    // 3. Legal 0-voxel empty prediction (`case0007` with Dataset 591 `liver_lesions` -> commits cleanly with predictionStatus="empty"!)
    const emptyHandle = await adminSdk.ai.runSegmentation({
      volume: volEmptyRef,
      modelId: "liver_lesions",
      backend: "heuristic-smoke",
      device: "cpu",
      fallbackToCpu: false,
      resultMode: "derived-segmentation-set",
      autoReconstruct3d: false,
      configKey: "default",
    })
    const emptyDone = await emptyHandle.waitForResult({ pollIntervalMs: 30 })
    const emptyOut = AiRunSegmentationOutputSchema.parse(emptyDone.output)

    expect(emptyOut.predictionStatus).toBe("empty")
    expect(emptyOut.segmentCount).toBe(1)
    expect(emptyOut.nonEmptySegmentCount).toBe(0)
    expect(emptyOut.emptySegmentCount).toBe(1)
    expect(emptyOut.segments[0]).toMatchObject({
      segmentId: "pred-liver-lesions",
      empty: true,
      voxelCount: 0,
    })
  }, 60_000)

  it("enforces GPU 1-slot concurrency mutex queueing, CUDA OOM LIMIT_EXCEEDED + fallbackToCpu retry, and clean job cancellation", async () => {
    let activeNow = 0
    let maxObservedConcurrency = 0
    let oomMode = false
    let slowCancelMode = false

    const { baseUrl, adminToken, volEmptyRef } = await startAiService({
      runAdapterOverride: async (req, effectiveDevice) => {
        if (oomMode && effectiveDevice !== "cpu") {
          throw new CoreStoreError(
            "LIMIT_EXCEEDED",
            "CUDA GPU ran out of memory during inference.",
            {
              retryable: true,
              details: { reason: "CUDA_OOM" },
              suggestions: ["Retry with fallbackToCpu: true or device: 'cpu'."],
            },
          )
        }

        activeNow += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeNow)
        try {
          const waitMs = slowCancelMode ? 4000 : 180
          await new Promise<void>((resolveWait, rejectWait) => {
            const timer = setTimeout(resolveWait, waitMs)
            const onAbort = () => {
              clearTimeout(timer)
              rejectWait(new CoreStoreError("CANCELLED", "Cancelled by Core."))
            }
            if (req.signal.aborted) {
              onAbort()
              return
            }
            req.signal.addEventListener("abort", onAbort, { once: true })
          })
          return {
            algorithmName: "MockGpuModel",
            modelId: req.modelSpec.id,
            modelVersion: "1.0.0",
            deviceUsed: effectiveDevice,
            fellBackToCpu: false,
            durationMs: 25,
            predictionStatus: "empty",
            segments: [
              {
                segmentId: "pred-liver-lesions",
                segmentNumber: 1,
                label: "AI Liver Lesions (591)",
                empty: true,
                voxelCount: 0,
                maskFilePath: null,
                fileName: null,
                sha256: null,
                byteLength: 0,
                dimensionsXYZ: req.regularGrid.dimensionsXYZ,
                offsetIjk: [0, 0, 0],
              },
            ],
          }
        } finally {
          activeNow -= 1
        }
      },
      prepareWeightsOverride: async (req) => {
        await new Promise<void>((resolveWait, rejectWait) => {
          const timer = setTimeout(resolveWait, 120)
          const onAbort = () => {
            clearTimeout(timer)
            rejectWait(new CoreStoreError("CANCELLED", "Weights prep cancelled."))
          }
          if (req.signal.aborted) {
            onAbort()
            return
          }
          req.signal.addEventListener("abort", onAbort, { once: true })
        })
        return {
          modelId: req.modelSpec.id,
          ready: true,
          weightsSha256: "b".repeat(64),
          datasets: req.modelSpec.requiredDatasets.map((d) => ({
            ...d,
            ready: true,
            sha256: "b".repeat(64),
          })),
        }
      },
    })

    const adminSdk = createClient({
      baseUrl,
      token: adminToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })

    // 1. ai.prepareWeights works workspace-scoped with per-model mutex & SHA-256 verification
    const [prepA, prepB] = await Promise.all([
      adminSdk.ai.prepareWeights(
        { modelId: "liver_lesions", verifyOnly: false },
        { idempotencyKey: "k-prep-1" },
      ),
      adminSdk.ai.prepareWeights(
        { modelId: "liver_lesions", verifyOnly: false },
        { idempotencyKey: "k-prep-2" },
      ),
    ])
    const [prepDoneA, prepDoneB] = await Promise.all([
      prepA.waitForResult({ pollIntervalMs: 25 }),
      prepB.waitForResult({ pollIntervalMs: 25 }),
    ])
    expect(AiPrepareWeightsOutputSchema.parse(prepDoneA.output).ready).toBe(true)
    expect(AiPrepareWeightsOutputSchema.parse(prepDoneB.output).weightsSha256).toBe("b".repeat(64))

    // 2. GPU 1-slot mutex serializes 2 concurrent ai.runSegmentation jobs
    const [h1, h2] = await Promise.all([
      adminSdk.ai.runSegmentation(
        {
          volume: volEmptyRef,
          modelId: "liver_lesions",
          backend: "totalsegmentator",
          device: "gpu",
          fallbackToCpu: false,
          resultMode: "derived-segmentation-set",
          configKey: "default",
        },
        { idempotencyKey: "k-gpu-mutex-1" },
      ),
      adminSdk.ai.runSegmentation(
        {
          volume: volEmptyRef,
          modelId: "liver_lesions",
          backend: "totalsegmentator",
          device: "gpu",
          fallbackToCpu: false,
          resultMode: "derived-segmentation-set",
          configKey: "default",
        },
        { idempotencyKey: "k-gpu-mutex-2" },
      ),
    ])
    const [r1, r2] = await Promise.all([
      h1.waitForResult({ pollIntervalMs: 25 }),
      h2.waitForResult({ pollIntervalMs: 25 }),
    ])
    expect(r1.status).toBe("succeeded")
    expect(r2.status).toBe("succeeded")
    expect(maxObservedConcurrency).toBe(1)

    // 3. CUDA OOM without fallbackToCpu -> LIMIT_EXCEEDED
    oomMode = true
    const oomHandle = await adminSdk.ai.runSegmentation(
      {
        volume: volEmptyRef,
        modelId: "liver_lesions",
        backend: "totalsegmentator",
        device: "gpu",
        fallbackToCpu: false,
        resultMode: "derived-segmentation-set",
        configKey: "default",
      },
      { idempotencyKey: "k-oom-fail" },
    )
    let oomErr: unknown
    try {
      await oomHandle.waitForResult({ pollIntervalMs: 25 })
    } catch (e) {
      oomErr = e
    }
    expect(oomErr).toBeInstanceOf(MedicalSpatialApiError)
    expect((oomErr as MedicalSpatialApiError).code).toBe("LIMIT_EXCEEDED")

    // 4. CUDA OOM WITH fallbackToCpu: true -> retries on CPU and succeeds cleanly!
    const fallbackHandle = await adminSdk.ai.runSegmentation(
      {
        volume: volEmptyRef,
        modelId: "liver_lesions",
        backend: "totalsegmentator",
        device: "gpu",
        fallbackToCpu: true,
        resultMode: "derived-segmentation-set",
        configKey: "default",
      },
      { idempotencyKey: "k-oom-fallback-cpu" },
    )
    const fallbackDone = await fallbackHandle.waitForResult({ pollIntervalMs: 25 })
    expect(fallbackDone.output.fellBackToCpu).toBe(true)
    expect(fallbackDone.output.deviceUsed).toBe("cpu")
    oomMode = false

    // 5. Active job cancellation terminates cleanly with status="cancelled"
    slowCancelMode = true
    const cancelHandle = await adminSdk.ai.runSegmentation(
      {
        volume: volEmptyRef,
        modelId: "liver_lesions",
        backend: "totalsegmentator",
        device: "gpu",
        fallbackToCpu: false,
        resultMode: "derived-segmentation-set",
        configKey: "default",
      },
      { idempotencyKey: "k-cancel-job" },
    )
    await new Promise((r) => setTimeout(r, 80))
    await cancelHandle.cancel()
    const finalCancelled = await adminSdk.waitForJob(cancelHandle.jobId, {
      pollIntervalMs: 25,
    })
    expect(finalCancelled.status).toBe("cancelled")
    slowCancelMode = false
  }, 60_000)

  it("enforces HV-1/HV-2/HV-3/HV-5 security hardening, Node/Python weightsSha256 parity, real subprocess kill/OOM, local-mask-draft, autoReconstruct3d, runId, and live HTTP inference with HU calibration", async () => {
    // --- 1. HV-5: GpuConcurrencyMutex dynamic limit increase (wakes waiters) & decrease (prevents over-concurrency) ---
    const mutex = new GpuConcurrencyMutex()
    const relA = await mutex.acquire(1)
    let bAcquired = false
    const pB = mutex.acquire(1).then((rel) => {
      bAcquired = true
      return rel
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(bAcquired).toBe(false)
    // Increasing limit 1 -> 2 immediately wakes waiter B!
    mutex.setLimit(2)
    const relB = await pB
    expect(bAcquired).toBe(true)
    expect(mutex.activeCount).toBe(2)

    // Decreasing limit 2 -> 1 prevents waiter C from acquiring until active drops below 1!
    let cAcquired = false
    const pC = mutex.acquire(1).then((rel) => {
      cAcquired = true
      return rel
    })
    relA()
    await new Promise((r) => setTimeout(r, 20))
    expect(cAcquired).toBe(false)
    expect(mutex.activeCount).toBe(1)
    relB()
    const relC = await pC
    expect(cAcquired).toBe(true)
    relC()

    // --- 2. HV-1 (Path traversal) + HV-2 (307 redirect block) + Live loopback HTTP HU calibration ---
    const stagingDir = mkdtempSync(join(tmpdir(), "ms-http-sec-"))
    cleanups.push(() => rmSync(stagingDir, { recursive: true, force: true }))
    const volPath = join(stagingDir, "vol.bin")
    writeFileSync(volPath, new Uint8Array(8 * 8 * 4 * 2))

    const captured: { body: Record<string, unknown> | null } = { body: null }
    let httpMode: "ok" | "traversal" | "redirect" = "ok"
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        captured.body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        if (httpMode === "redirect") {
          res.statusCode = 307
          res.setHeader("Location", "https://evil.example.com/exfiltrate")
          res.end()
          return
        }
        const mask = Buffer.alloc(8 * 8 * 4, 0)
        mask[0] = 1
        mask[1] = 1
        res.statusCode = 200
        res.setHeader("Content-Type", "application/json")
        res.end(
          JSON.stringify({
            modelName: "LoopbackTritonMock",
            modelVersion: "2.0.0",
            device: "gpu",
            segments: [
              {
                segmentId: httpMode === "traversal" ? "../../pwned" : "http-lesion",
                segmentNumber: 1,
                label: "HTTP Lesion",
                maskBase64: mask.toString("base64"),
                dimensionsXYZ: [8, 8, 4],
                offsetIjk: [0, 0, 0],
              },
            ],
          }),
        )
      })
    })
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()))
    cleanups.push(
      () => new Promise<void>((r) => httpServer.close(() => r())),
    )
    const httpPort = (httpServer.address() as { port: number }).port
    const httpEndpoint = `http://127.0.0.1:${httpPort}`
    const httpAdapter = new HttpInferenceAiProviderAdapter()
    const spec591 = AI_MODEL_CATALOG.find((m) => m.id === "liver_lesions")!
    const baseReq = {
      workspaceId: "ws-http",
      projectId: "proj-http",
      config: {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: "ws-http",
        configKey: "default",
        defaultModelId: "liver_lesions",
        backend: "http" as const,
        device: "gpu" as const,
        gpuConcurrencyLimit: 1,
        autoReconstruct3d: false,
        modelEndpoint: httpEndpoint,
        modelPresets: {},
        backendLabels: {},
        updatedBy: null,
        updatedAt: new Date().toISOString(),
      },
      modelSpec: spec591,
      backend: "http" as const,
      device: "gpu" as const,
      fallbackToCpu: false,
      volumePath: volPath,
      volumeDtype: "int16" as const,
      rescaleSlope: 1.5,
      rescaleIntercept: -1024,
      regularGrid: makeCtGrid(),
      stagingDir,
      signal: new AbortController().signal,
      reportProgress: () => {},
    }

    // Live loopback HTTP inference passes HU calibration (rescaleSlope/rescaleIntercept)
    const httpOk = await httpAdapter.runSegmentation(baseReq)
    expect(httpOk.predictionStatus).toBe("ok")
    expect(httpOk.segments[0]!.voxelCount).toBe(2)
    expect(captured.body?.rescaleSlope).toBe(1.5)
    expect(captured.body?.rescaleIntercept).toBe(-1024)

    // HV-1: Malicious traversal segmentId is rejected before writing any file outside staging!
    httpMode = "traversal"
    await expect(httpAdapter.runSegmentation(baseReq)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    })
    expect(existsSync(resolve(stagingDir, "http-out", "http-mask-../../pwned.u8.bin"))).toBe(false)

    // HV-2: 307 redirect is blocked (redirect: "error")!
    httpMode = "redirect"
    await expect(httpAdapter.runSegmentation(baseReq)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    })

    // --- 3. Spec High #2: Empty fold_0 dir NOT ready + Node/Python weightsSha256 byte-for-byte parity ---
    const weightsDir = mkdtempSync(join(tmpdir(), "ms-weights-parity-"))
    cleanups.push(() => rmSync(weightsDir, { recursive: true, force: true }))
    const emptyFoldDir = join(weightsDir, "Dataset591_liver_lesions", "fold_0")
    mkdirSync(emptyFoldDir, { recursive: true })
    const uvProvider = new UvPythonAiProviderAdapter({ weightsRootDir: weightsDir })
    const emptyVerify = await uvProvider.prepareWeights({
      config: baseReq.config,
      modelSpec: spec591,
      verifyOnly: true,
      signal: new AbortController().signal,
      reportProgress: () => {},
    })
    expect(emptyVerify.ready).toBe(false)
    expect(emptyVerify.weightsSha256).toBeNull()

    // Populate non-empty checkpoint -> Node (verifyOnly=true) & Python (verifyOnly=false) MUST produce IDENTICAL weightsSha256!
    writeFileSync(join(emptyFoldDir, "checkpoint_final.pth"), Buffer.from("REAL_WEIGHT_BYTES_591"))
    writeFileSync(join(weightsDir, "Dataset591_liver_lesions", "plans.json"), JSON.stringify({ v: 1 }))

    const nodeVerify = await uvProvider.prepareWeights({
      config: baseReq.config,
      modelSpec: spec591,
      verifyOnly: true,
      signal: new AbortController().signal,
      reportProgress: () => {},
    })
    const pyVerify = await uvProvider.prepareWeights({
      config: baseReq.config,
      modelSpec: spec591,
      verifyOnly: false,
      signal: new AbortController().signal,
      reportProgress: () => {},
    })
    expect(nodeVerify.ready).toBe(true)
    expect(pyVerify.ready).toBe(true)
    expect(nodeVerify.weightsSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(pyVerify.weightsSha256).toBe(nodeVerify.weightsSha256)

    // --- 4. HV-3 RBAC + weightsSha256 on real run + local-mask-draft + autoReconstruct3d + runId ---
    let issuedChildToken: string | null = null
    const { svc, baseUrl, adminToken, volMultiRef: volRichRef } = await startAiService({
      weightsRootDir: weightsDir,
      onChildTokenIssued: ({ token }) => {
        issuedChildToken = token
      },
    })
    const adminSdk = createClient({
      baseUrl,
      token: adminToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })

    // Create a ResearchRun and run real heuristic-smoke WITH autoReconstruct3d + runId + ready weights!
    const pc = adminSdk.projects.open("proj-liver")
    const runCreated = await pc.runs.create({
      title: "B5 AI Audit Run",
      inputRevisions: [{ role: "volume", artifact: volRichRef }],
      idempotencyKey: "k-b5-run-create",
    })
    const fullRunHandle = await adminSdk.ai.runSegmentation(
      {
        volume: volRichRef,
        modelId: "liver_lesions",
        backend: "heuristic-smoke",
        device: "cpu",
        resultMode: "derived-segmentation-set",
        autoReconstruct3d: true,
        runId: runCreated.run.runId,
      },
      { idempotencyKey: "k-b5-full-recon-run" },
    )
    const fullRunDone = await fullRunHandle.waitForResult({ pollIntervalMs: 40 })
    const fullRunOut = AiRunSegmentationOutputSchema.parse(fullRunDone.output)
    expect(fullRunOut.predictionStatus).toBe("ok")
    expect(fullRunOut.surfaceRefs.length).toBeGreaterThanOrEqual(1)
    expect(fullRunOut.runId).toBe(runCreated.run.runId)

    // Inspect provenance -> weightsSha256 MUST match Node/Python digest!
    const inspectedCandidate = await pc.algorithm.inspectResult(fullRunOut.segmentation)
    expect(inspectedCandidate.externalAlgorithmProvenance.callerDeclared.weightsSha256).toBe(
      nodeVerify.weightsSha256,
    )

    // Verify resultMode: "local-mask-draft" updates an open draft cleanly
    const draftCreated = await pc.drafts.create({
      base: fullRunOut.segmentation,
      idempotencyKey: "k-b5-draft-create",
    })
    const draftSegHandle = await adminSdk.ai.runSegmentation(
      {
        volume: volRichRef,
        modelId: "liver_lesions",
        backend: "heuristic-smoke",
        device: "cpu",
        resultMode: "local-mask-draft",
        draftId: draftCreated.draft.draftId,
        expectedHead: draftCreated.draft.head,
        targetSegmentId: "pred-liver-lesions",
      },
      { idempotencyKey: "k-b5-draft-mode" },
    )
    const draftSegDone = await draftSegHandle.waitForResult({ pollIntervalMs: 40 })
    expect(draftSegDone.output.resultMode).toBe("local-mask-draft")
    expect(draftSegDone.output.draftId).toBe(draftCreated.draft.draftId)
    expect(draftSegDone.output.segmentation.revision).toBe(2)

    // HV-3: Completed job's child token MUST be revoked (401), AND a live ai-worker-child-* token
    // MUST still be rejected (403) on ai.configureModels, ai.prepareWeights, and ai.runSegmentation!
    expect(issuedChildToken).toBeTruthy()
    const revokedChildSdk = createClient({
      baseUrl: svc.baseUrl,
      token: issuedChildToken!,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })
    await expect(
      revokedChildSdk.ai.listModels(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 })

    const liveChildToken = svc.runtime.authManager.issueCredential({
      principal: {
        actorId: "ai-worker-child-live-test",
        actorType: "service",
        principalKind: "cli",
        allowedWorkspaces: ["ws-b5-ai"],
        allowedProjects: ["ws-b5-ai:proj-liver"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        ],
      },
    }).token
    const childSdk = createClient({
      baseUrl: svc.baseUrl,
      token: liveChildToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })
    await expect(
      childSdk.ai.configureModels(
        { defaultModelId: "liver_vessels" },
        { idempotencyKey: "k-child-cfg-deny" },
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })
    await expect(
      childSdk.ai.prepareWeights(
        { modelId: "liver_lesions", verifyOnly: true },
        { idempotencyKey: "k-child-prep-deny" },
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })
    await expect(
      childSdk.ai.runSegmentation(
        { volume: volRichRef, modelId: "liver_lesions", backend: "heuristic-smoke" },
        { idempotencyKey: "k-child-run-deny" },
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // HV-3: Segment-restricted principal MUST be rejected (403) on ai.runSegmentation!
    const segScopedToken = svc.runtime.authManager.issueCredential({
      principal: {
        actorId: "seg-scoped-agent",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: ["ws-b5-ai"],
        allowedProjects: ["ws-b5-ai:proj-liver"],
        allowedSegments: ["seg-only-1"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.PROJECT_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
        ],
      },
    }).token
    const segScopedSdk = createClient({
      baseUrl: svc.baseUrl,
      token: segScopedToken,
      workspaceId: "ws-b5-ai",
      projectId: "proj-liver",
    })
    await expect(
      segScopedSdk.ai.runSegmentation(
        { volume: volRichRef, modelId: "liver_lesions", backend: "heuristic-smoke" },
        { idempotencyKey: "k-seg-scoped-deny" },
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED", httpStatus: 403 })

    // HV-3: Comment-grant principal MUST be rejected (403) on legacy POST /v1/cases/models/config!
    const grantToken = svc.runtime.authManager.issueCredential({
      principal: {
        actorId: "grant-agent",
        actorType: "agent",
        principalKind: "cli",
        commentGrantId: "cgrant-b5-1",
        allowedWorkspaces: ["ws-b5-ai"],
        allowedProjects: ["ws-b5-ai:proj-liver"],
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
        ],
      },
    }).token
    const legacyResp = await svc.runtime.app.request("/v1/cases/models/config", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:43101",
        Authorization: `Bearer ${grantToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ defaultModelId: "liver_vessels" }),
    })
    expect(legacyResp.status).toBe(403)

    // --- 5. Real subprocess killProcessTree cancellation & real stderr __AI_ERROR__ CUDA_OOM ---
    const fakeAdaptersDir = mkdtempSync(join(tmpdir(), "ms-real-subproc-"))
    cleanups.push(() => rmSync(fakeAdaptersDir, { recursive: true, force: true }))

    // Script 1: Sleeps 30s to test real process-tree kill on AbortSignal
    const sleepAdapterPath = join(fakeAdaptersDir, "prepare_weights_adapter.py")
    writeFileSync(
      sleepAdapterPath,
      [
        "import time, sys",
        "print('{\"type\":\"progress\",\"percent\":10,\"phase\":\"downloading\",\"message\":\"sleeping\"}', flush=True)",
        "time.sleep(30)",
      ].join("\n"),
      "utf8",
    )
    const subprocProvider = new UvPythonAiProviderAdapter({
      repoRoot: REPO_ROOT,
      adapterDirOverride: fakeAdaptersDir,
      weightsRootDir: weightsDir,
    })
    const cancelAc = new AbortController()
    const cancelTimer = setTimeout(() => cancelAc.abort(), 350)
    try {
      await expect(
        subprocProvider.prepareWeights({
          config: baseReq.config,
          modelSpec: spec591,
          verifyOnly: false,
          signal: cancelAc.signal,
          reportProgress: () => {},
        }),
      ).rejects.toMatchObject({ code: "CANCELLED" })
    } finally {
      clearTimeout(cancelTimer)
    }

    // Script 2: Emits __AI_ERROR__ CUDA_OOM on GPU, succeeds on CPU fallback!
    const oomAdapterPath = join(fakeAdaptersDir, "run_segmentation_adapter.py")
    writeFileSync(
      oomAdapterPath,
      [
        "import argparse, json, sys",
        "from pathlib import Path",
        "p = argparse.ArgumentParser()",
        "p.add_argument('--manifest', required=True)",
        "p.add_argument('--output-dir', required=True)",
        "a = p.parse_args()",
        "m = json.loads(Path(a.manifest).read_text('utf-8'))",
        "if m['device'] != 'cpu':",
        "    print('__AI_ERROR__:' + json.dumps({'code':'CUDA_OOM','message':'CUDA out of memory'}), flush=True)",
        "    sys.exit(3)",
        "print('__AI_RESULT__:' + json.dumps({'algorithmName':'SubprocTest','modelId':m['modelId'],'modelVersion':'1.0.0','deviceUsed':'cpu','durationMs':5,'predictionStatus':'empty','segments':[{'segmentId':'pred-1','segmentNumber':1,'label':'Empty','empty':True,'voxelCount':0,'dimensionsXYZ':m['dimensionsXYZ'],'offsetIjk':[0,0,0]}]}), flush=True)",
      ].join("\n"),
      "utf8",
    )
    const oomSubprocRes = await subprocProvider.runSegmentation({
      ...baseReq,
      backend: "totalsegmentator",
      device: "gpu",
      fallbackToCpu: true,
    })
    expect(oomSubprocRes.fellBackToCpu).toBe(true)
    expect(oomSubprocRes.deviceUsed).toBe("cpu")
    expect(oomSubprocRes.predictionStatus).toBe("empty")
  }, 90_000)

  it("scales internal AI upload limits above 64 MiB for thin-slice >256-slice CT masks and cleans up upload staging (#145)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ms-ai-large-mask-"))
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }))
    const wsDir = join(tempDir, "ws")
    mkdirSync(wsDir, { recursive: true })

    const bytes385 = 512 * 512 * 385 // 100,925,440 bytes (~96.25 MiB > 64 MiB default)
    const largeMaskPath = join(tempDir, "lung-385.u8.bin")
    writeFileSync(largeMaskPath, Buffer.alloc(bytes385))

    const singleLimits = computeAiMaskUploadLimits(
      [{ empty: false, voxelCount: 1000, maskFilePath: largeMaskPath, dimensionsXYZ: [512, 512, 385] }],
      "derived-segmentation-set",
    )
    expect(singleLimits.maxFileBytes).toBe(bytes385)
    expect(singleLimits.maxBytes).toBeGreaterThanOrEqual(512 * 1024 * 1024)

    const multiLimits = computeAiMaskUploadLimits(
      Array.from({ length: 8 }, () => ({ empty: false, voxelCount: 1000, maskFilePath: largeMaskPath, dimensionsXYZ: [512, 512, 385] as const })),
      "derived-segmentation-set",
    )
    expect(multiLimits.maxFileBytes).toBe(bytes385)
    expect(multiLimits.maxBytes).toBe(bytes385 * 8)

    // Verify staging a 68 MiB mask fails under default 64 MiB quota but succeeds with computed AI limits and cleans up cleanly
    const mask68MiB = new Uint8Array(68 * 1024 * 1024)
    const mask68Path = join(tempDir, "mask-68mib.u8.bin")
    writeFileSync(mask68Path, mask68MiB)
    const store = WorkspaceStore.open({ workspaceDir: wsDir })
    try {
      store.createProject({ projectId: "proj-large-mask", name: "Large Mask Test" })
      const defaultSession = createUploadSession(store, { projectId: "proj-large-mask", actorId: "ai-test" })
      await expect(
        stageUploadFileFromStream(store, {
          uploadSessionId: defaultSession.uploadSessionId,
          fileName: "mask-68mib.u8.bin",
          mediaType: "application/octet-stream",
          stream: new ReadableStream({ start(c) { c.enqueue(mask68MiB); c.close() } }),
          expectedContentLength: mask68MiB.byteLength,
        }),
      ).rejects.toThrow(/exceeds per-file limit/)
      removeUploadSessionDir(store.paths.rootDir, defaultSession.uploadSessionId)

      const aiLimits = computeAiMaskUploadLimits(
        [{ empty: false, voxelCount: 100, maskFilePath: mask68Path, dimensionsXYZ: [512, 512, 272] }],
        "derived-segmentation-set",
      )
      const aiSession = createUploadSession(store, { projectId: "proj-large-mask", actorId: "ai-test", limits: aiLimits })
      const staged = await stageUploadFileFromStream(store, {
        uploadSessionId: aiSession.uploadSessionId,
        fileName: "mask-68mib.u8.bin",
        mediaType: "application/octet-stream",
        stream: new ReadableStream({ start(c) { c.enqueue(mask68MiB); c.close() } }),
        expectedContentLength: mask68MiB.byteLength,
      })
      expect(staged.file.byteLength).toBe(mask68MiB.byteLength)
      removeUploadSessionDir(store.paths.rootDir, aiSession.uploadSessionId)
      expect(existsSync(join(store.paths.rootDir, "staging", "uploads", aiSession.uploadSessionId))).toBe(false)
    } finally {
      store.close()
    }
  })
})
