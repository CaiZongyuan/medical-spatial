import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { CoreStoreError } from "@medical-spatial/core"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  HttpInferenceAiProviderAdapter,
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
})
