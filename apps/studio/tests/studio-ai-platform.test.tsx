// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  AiRunSegmentationOutputSchema,
  SCHEMA_VERSION,
  SseEventEnvelopeSchema,
  type AiListModelsOutput,
  type AiRunSegmentationOutput,
  type ArtifactRef,
  type DraftRecord,
} from "@medical-spatial/contracts"
import type { ParsedMsbgSurface } from "@medical-spatial/imaging/surface-viewport"
import type { StudioFormalMeshRecord } from "../src/lib/studio-spatial-controller"
import { createStudioClient } from "../src/lib/studio-core"
import {
  computeSegmentationComparisonMetrics,
  mapAiJobPhaseToStageIndex,
  recommendAiModelForStudy,
} from "../src/lib/studio-ai-comparison"
import { LocalAiSegmentationSheet } from "../src/components/LocalAiSegmentationSheet"
import { StudyWorkspaceView } from "../src/components/StudyWorkspaceView"
import { Surface3DPanel } from "../src/components/Surface3DPanel"
import type {
  StudioConnectionConfig,
  StudioSegmentationSummary,
  StudioStudyItem,
} from "../src/lib/studio-types"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const MOCK_TIME = "2026-12-24T04:00:00.000Z"
const MOCK_SHA = "c".repeat(64)

function makeGrid(nz = 8) {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      schemaVersion: SCHEMA_VERSION,
      kind: "patient" as const,
      frameId: "frame-b5-studio",
      dicomFrameOfReferenceUID: "1.2.840.10008.99.5.99",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [8, 8, nz] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, -4,
      0, 1, 0, -4,
      0, 0, 2.5, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makeSeg(
  id: string,
  name: string,
  segments: Array<{ id: string; num: number; label: string; vox: number; ml: number }>,
): StudioSegmentationSummary {
  return {
    ref: { id, revision: 1 },
    name,
    updatedAt: MOCK_TIME,
    segments: segments.map((s) => ({
      segmentId: s.id,
      segmentNumber: s.num,
      label: s.label,
      voxelCount: s.vox,
      volumeMm3: s.ml * 1000,
      volumeMl: s.ml,
      nonEmptySlices: s.vox > 0 ? [2, 3] : [],
      bboxIjk: s.vox > 0 ? [1, 4, 1, 4, 2, 4] : null,
    })),
  }
}

function makeStudy(overrides?: Partial<StudioStudyItem>): StudioStudyItem {
  const nz = 8
  return {
    projectId: "proj-b5-studio",
    projectName: "CRLM 肝脏评估研究",
    volumeRef: { id: "vol-liver-ct", revision: 1 },
    name: "CRLM-CT-0007 门脉期",
    modality: "CT",
    dimensionsXYZ: [8, 8, nz],
    spacingMm: [1, 1, 2.5],
    sliceCount: nz,
    huRange: [-1024, 1500],
    regularGrid: makeGrid(nz),
    sourceSeriesDigestSha256: MOCK_SHA,
    segmentations: [
      makeSeg("seg-ref", "SEG Ref (临床参考)", [
        { id: "seg-1-liver", num: 1, label: "Liver", vox: 120, ml: 1.2 },
        { id: "seg-2-lesion", num: 2, label: "Tumor", vox: 24, ml: 0.24 },
      ]),
      makeSeg("seg-ai-008", "AI 008 (肝脏血管病灶)", [
        { id: "pred-liver-vessels", num: 1, label: "AI Liver Vessels", vox: 100, ml: 1.0 },
      ]),
      makeSeg("seg-ai-591", "AI 591 (病灶专检)", [
        { id: "pred-liver-lesions", num: 1, label: "AI Liver Lesions", vox: 30, ml: 0.3 },
      ]),
      makeSeg("seg-ai-297", "AI 297 (快速全肝)", [
        { id: "pred-liver", num: 1, label: "AI Liver", vox: 115, ml: 1.15 },
      ]),
    ],
    drafts: [],
    status: "imported",
    updatedAt: MOCK_TIME,
    ...overrides,
  }
}

function makeMockAiListOutput(): AiListModelsOutput {
  return {
    schemaVersion: SCHEMA_VERSION,
    workspaceId: "ws-b5-studio",
    config: {
      schemaVersion: SCHEMA_VERSION,
      workspaceId: "ws-b5-studio",
      configKey: "default",
      defaultModelId: "liver_vessels",
      backend: "heuristic-smoke",
      device: "auto",
      gpuConcurrencyLimit: 1,
      autoReconstruct3d: false,
      modelEndpoint: "",
      modelPresets: {},
      backendLabels: {},
      updatedBy: "clinician",
      updatedAt: MOCK_TIME,
    },
    runtime: {
      torchInstalled: true,
      totalsegmentatorInstalled: true,
      cudaAvailable: true,
      gpuName: "NVIDIA RTX 4090",
      freeVramMb: 20480,
      totalVramMb: 24576,
      activeGpuJobs: 0,
      queuedGpuJobs: 0,
      gpuConcurrencyLimit: 1,
      installAiHint: "uv sync --directory engine/spatial --extra ai",
    },
    backends: [
      {
        id: "totalsegmentator",
        label: "本机深度学习引擎 (GPU/CPU)",
        defaultLabel: "本机深度学习引擎 (GPU/CPU)",
        customLabel: "",
        available: true,
        supportsPrompts: false,
      },
      {
        id: "heuristic-smoke",
        label: "快速烟测引擎 (零 GPU)",
        defaultLabel: "快速烟测引擎 (零 GPU)",
        customLabel: "",
        available: true,
        supportsPrompts: false,
      },
    ],
    providers: [
      {
        id: "uv-python",
        kind: "uv-python",
        displayName: "Managed uv Python AI Provider",
        available: true,
        supportsPrompts: false,
        bundled: false,
        licenseBoundary: "Apache-2.0 / Academic (Dataset 570)",
        supportedBackends: ["totalsegmentator", "heuristic-smoke"],
      },
    ],
    models: [
      {
        id: "liver_vessels",
        category: "liver",
        organLabel: "肝脏 · 血管与病灶",
        modality: "CT",
        label: "肝脏血管与病灶分割 (Dataset 008)",
        displayName: "肝脏血管与病灶分割 (Dataset 008)",
        defaultLabel: "肝脏血管与病灶分割 (Dataset 008)",
        customAlias: "",
        customNote: "",
        enabled: true,
        isDefault: true,
        taskId: 8,
        requiredDatasets: [
          {
            datasetId: "Dataset008",
            datasetPrefix: "Dataset008_HepaticVessel",
            taskId: 8,
            ready: true,
            sha256: null,
          },
        ],
        outputs: ["liver_vessels", "liver_tumor"],
        description: "提取肝内门静脉/肝静脉及占位病灶",
        license: "Apache-2.0",
        nonCommercial: false,
        estimatedSecondsGpu: 18,
        estimatedSecondsCpu: 110,
        vramRequiredMb: 4096,
        weightsReady: true,
        runtimeReady: true,
        providerId: "uv-python",
      },
      {
        id: "liver_lesions",
        category: "liver",
        organLabel: "肝脏 · 病灶专检 (591)",
        modality: "CT",
        label: "肝脏病灶专检模型 (Dataset 591)",
        displayName: "肝脏病灶专检模型 (Dataset 591)",
        defaultLabel: "肝脏病灶专检模型 (Dataset 591)",
        customAlias: "",
        customNote: "",
        enabled: true,
        isDefault: false,
        taskId: 591,
        requiredDatasets: [
          {
            datasetId: "Dataset591",
            datasetPrefix: "Dataset591_liver_lesions",
            taskId: 591,
            ready: true,
            sha256: null,
          },
        ],
        outputs: ["liver_lesions"],
        description: "高灵敏度肝脏病灶专检模型（互补 008 漏检与空预测病例）",
        license: "Apache-2.0",
        nonCommercial: false,
        estimatedSecondsGpu: 22,
        estimatedSecondsCpu: 130,
        vramRequiredMb: 4608,
        weightsReady: true,
        runtimeReady: true,
        providerId: "uv-python",
      },
      {
        id: "liver_fast",
        category: "liver",
        organLabel: "肝脏 · 全肝与病灶",
        modality: "CT",
        label: "全肝轮廓与血管病灶联合分割 (297+008)",
        displayName: "全肝轮廓与血管病灶联合分割 (297+008)",
        defaultLabel: "全肝轮廓与血管病灶联合分割 (297+008)",
        customAlias: "",
        customNote: "",
        enabled: true,
        isDefault: false,
        taskId: 297,
        requiredDatasets: [
          {
            datasetId: "Dataset297",
            datasetPrefix: "Dataset297_TotalSegmentator_total_3mm_1559subj",
            taskId: 297,
            ready: true,
            sha256: null,
          },
          {
            datasetId: "Dataset008",
            datasetPrefix: "Dataset008_HepaticVessel",
            taskId: 8,
            ready: false,
            sha256: null,
          },
        ],
        outputs: ["liver", "liver_vessels", "liver_tumor"],
        description: "联合提取肝脏整体轮廓、肝内血管与占位病灶",
        license: "Apache-2.0",
        nonCommercial: false,
        estimatedSecondsGpu: 28,
        estimatedSecondsCpu: 165,
        vramRequiredMb: 5120,
        weightsReady: false,
        runtimeReady: true,
        providerId: "uv-python",
      },
    ],
  }
}

function makeValidSseFrame(envelope: {
  readonly sequence: number
  readonly eventType: string
  readonly workspaceId: string
  readonly projectId: string | null
  readonly jobId: string
  readonly operationId: string
  readonly payload: Record<string, unknown>
}): string {
  const validated = SseEventEnvelopeSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    sequence: envelope.sequence,
    eventType: envelope.eventType,
    workspaceId: envelope.workspaceId,
    projectId: envelope.projectId,
    jobId: envelope.jobId,
    operationId: envelope.operationId,
    actorId: "clinician",
    createdAt: MOCK_TIME,
    payload: envelope.payload,
  })
  return `id: ${validated.sequence}\nevent: ${validated.eventType}\ndata: ${JSON.stringify(validated)}\n\n`
}

function makeSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

async function flushUi(ms = 30) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

describe("Phase 2 / B5 Studio AI Platform UX (Recommendations, SSE 5-Stage, Empty Banner, Multi-Model Compare, 3D Multi-Source)", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it("computes structured model recommendations from modality, intensityUnit, Z-coverage, and existing labels", () => {
    const liverWithLesionStudy = makeStudy()
    const recLiver = recommendAiModelForStudy(liverWithLesionStudy)
    expect(recLiver.modelId).toBe("liver_lesions")
    expect(recLiver.complementaryModelId).toBe("liver_vessels")
    expect(recLiver.signals.modality).toBe("CT")
    expect(recLiver.signals.intensityUnit).toBe("HU")
    expect(recLiver.signals.zCoverageMm).toBe(20)
    expect(recLiver.signals.existingLabels).toContain("Tumor")

    const thoraxStudy = makeStudy({
      name: "NSCLC-Chest-CT",
      segmentations: [],
    })
    expect(recommendAiModelForStudy(thoraxStudy).modelId).toBe("lung_nodules")

    const wideAbdomenStudy = makeStudy({
      name: "Body-Survey-01",
      sliceCount: 200,
      spacingMm: [1, 1, 2.5],
      segmentations: [],
    })
    expect(recommendAiModelForStudy(wideAbdomenStudy).modelId).toBe("total_fast")
    expect(mapAiJobPhaseToStageIndex("publishing", "running")).toBe(3)
  })

  it("computes exact Union Dice, volume delta mL, and 2D missed connected components for comparison overlays", () => {
    const primarySeg = makeSeg("seg-ref", "SEG Ref", [
      { id: "s1", num: 1, label: "Tumor", vox: 20, ml: 2.5 },
    ])
    const comparedSeg = makeSeg("seg-ai", "AI 008", [
      { id: "p1", num: 1, label: "AI Tumor", vox: 12, ml: 1.1 },
    ])

    // 8x8 slice: primary has TWO disconnected 2x2 components (top-left & bottom-right).
    // compared hits only the top-left component (100% overlap there) and completely misses bottom-right -> 1 missed component!
    const primarySlice = new Uint8Array(64)
    const comparedSlice = new Uint8Array(64)
    for (const [x, y] of [
      [1, 1],
      [2, 1],
      [1, 2],
      [2, 2],
    ]) {
      primarySlice[y * 8 + x] = 1
      comparedSlice[y * 8 + x] = 1
    }
    for (const [x, y] of [
      [5, 5],
      [6, 5],
      [5, 6],
      [6, 6],
    ]) {
      primarySlice[y * 8 + x] = 1
    }

    const metrics = computeSegmentationComparisonMetrics({
      primarySeg,
      comparedSeg,
      primarySliceUnionMask: primarySlice,
      comparedSliceUnionMask: comparedSlice,
      sliceWidth: 8,
      sliceHeight: 8,
    })

    // primary=8 px, compared=4 px, intersection=4 px -> Dice = 2*4/(8+4) = 0.6667
    expect(metrics.sliceMeasured).toBe(true)
    expect(metrics.unionDice).toBeCloseTo(0.6667, 3)
    expect(metrics.volumeDeltaMl).toBeCloseTo(-1.4, 3)
    expect(metrics.missedConnectedComponents).toBe(1)

    // Empty AI prediction (0 mL) vs non-empty reference (2.5 mL) on an empty axial slice MUST NOT report Dice 1.000!
    const emptyAiSeg = makeSeg("seg-empty", "AI 008 (0 lesions)", [
      { id: "p0", num: 1, label: "AI Tumor", vox: 0, ml: 0 },
    ])
    const emptySliceMetrics = computeSegmentationComparisonMetrics({
      primarySeg,
      comparedSeg: emptyAiSeg,
      primarySliceUnionMask: new Uint8Array(64),
      comparedSliceUnionMask: new Uint8Array(64),
      sliceWidth: 8,
      sliceHeight: 8,
    })
    expect(emptySliceMetrics.unionDice).toBe(0)
    expect(emptySliceMetrics.sliceBothEmpty).toBe(true)

    // Two non-empty 3D segmentations that both happen to be empty on slice Z=0 return unionDice: null (本层均无标注), NOT 1.000!
    const bothEmptySlice = computeSegmentationComparisonMetrics({
      primarySeg,
      comparedSeg,
      primarySliceUnionMask: new Uint8Array(64),
      comparedSliceUnionMask: new Uint8Array(64),
      sliceWidth: 8,
      sliceHeight: 8,
    })
    expect(bothEmptySlice.unionDice).toBeNull()
    expect(bothEmptySlice.sliceBothEmpty).toBe(true)
  })

  it("drives LocalAiSegmentationSheet through Core ai.listModels, single-connection schema-valid SSE 5-stage progress without reconnect loop, and dual human governance actions", async () => {
    const aiListOut = makeMockAiListOutput()
    const runResult: AiRunSegmentationOutput = AiRunSegmentationOutputSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: "ws-b5-studio",
      projectId: "proj-b5-studio",
      volume: { id: "vol-liver-ct", revision: 1 },
      modelId: "liver_lesions",
      displayName: "肝脏病灶专检模型 (Dataset 591)",
      providerId: "uv-python",
      backend: "heuristic-smoke",
      deviceUsed: "cuda:0",
      fellBackToCpu: false,
      resultMode: "derived-segmentation-set",
      predictionStatus: "ok",
      segmentation: { id: "seg-ai-new-591", revision: 1 },
      draftId: null,
      submitJobId: "job-submit-591",
      segmentCount: 1,
      nonEmptySegmentCount: 1,
      emptySegmentCount: 0,
      segments: [
        {
          segmentId: "pred-liver-lesions",
          segmentNumber: 1,
          label: "AI Liver Lesions",
          empty: false,
          voxelCount: 42,
          volumeMm3: 105,
          volumeMl: 0.105,
          bboxIjk: [1, 5, 1, 5, 2, 5],
          logicalMaskSha256: MOCK_SHA,
          objectDigestSha256: MOCK_SHA,
        },
      ],
      surfaceRefs: [],
      durationMs: 320,
      runId: null,
    })

    let sseOpenCount = 0
    let getJobCallCount = 0
    let runRequestedPayload: Record<string, unknown> | null = null
    let pushSseCompletion!: () => void

    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/operations/ai.listModels")) {
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "ai.listModels",
            operationVersion: "1.0.0",
            data: aiListOut,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/operations/ai.runSegmentation")) {
        runRequestedPayload = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "ai.runSegmentation",
            operationVersion: "1.0.0",
            jobId: "job-ai-sse-1",
            status: "queued",
            replayed: false,
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/v1/events")) {
        sseOpenCount += 1
        const encoder = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                makeValidSseFrame({
                  sequence: 1,
                  eventType: "job.started",
                  workspaceId: "ws-b5-studio",
                  projectId: "proj-b5-studio",
                  jobId: "job-ai-sse-1",
                  operationId: "ai.runSegmentation",
                  payload: {
                    jobId: "job-ai-sse-1",
                    status: "running",
                    progress: {
                      percent: 45,
                      phase: "inferring",
                      message: "AI 推理中 (45%)",
                      updatedAt: MOCK_TIME,
                    },
                  },
                }),
              ),
            )
            pushSseCompletion = () => {
              controller.enqueue(
                encoder.encode(
                  makeValidSseFrame({
                    sequence: 2,
                    eventType: "job.succeeded",
                    workspaceId: "ws-b5-studio",
                    projectId: "proj-b5-studio",
                    jobId: "job-ai-sse-1",
                    operationId: "ai.runSegmentation",
                    payload: {
                      jobId: "job-ai-sse-1",
                      status: "succeeded",
                    },
                  }),
                ),
              )
              controller.close()
            }
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      }
      if (url.includes("/v1/jobs/job-ai-sse-1")) {
        getJobCallCount += 1
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              schemaVersion: SCHEMA_VERSION,
              jobId: "job-ai-sse-1",
              workspaceId: "ws-b5-studio",
              projectId: "proj-b5-studio",
              actorId: "clinician",
              operationId: "ai.runSegmentation",
              operationName: "ai.runSegmentation",
              operationVersion: "1.0.0",
              idempotencyKey: "k-1",
              inputHash: MOCK_SHA,
              status: "succeeded",
              progress: {
                percent: 100,
                phase: "done",
                message: "完成",
                updatedAt: MOCK_TIME,
              },
              result: runResult,
              receipt: null,
              error: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
              completedAt: MOCK_TIME,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }

    const onCompleted = vi.fn(async () => {})
    const onAdopt = vi.fn(async () => {})
    const onSubmitReview = vi.fn(async () => {})
    const connection: StudioConnectionConfig = {
      baseUrl: "http://127.0.0.1:43199",
      token: "tok-b5",
      workspaceId: "ws-b5-studio",
    }

    await act(async () => {
      root.render(
        <LocalAiSegmentationSheet
          open
          onClose={() => {}}
          study={makeStudy()}
          workspaceId="ws-b5-studio"
          connection={connection}
          fetchImpl={fetchMock}
          readOnly={false}
          onSegmentationCompleted={onCompleted}
          onAdoptCandidateToDraft={onAdopt}
          onSubmitCandidateForReview={onSubmitReview}
          onOpenImportSeg={() => {}}
        />,
      )
    })
    await flushUi(60)

    // Structured recommendation + GPU VRAM + Dataset 591 + composite weight status + license badge visible
    expect(
      container.querySelector('[data-testid="ai-structured-recommendation"]')
        ?.textContent,
    ).toContain("591")
    expect(
      container.querySelector('[data-testid="ai-model-option-liver_lesions"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="ai-model-option-liver_fast"]')
        ?.textContent,
    ).toContain("297✓+8○")
    expect(container.textContent).toContain("NVIDIA RTX 4090")
    expect(
      container.querySelector('[data-testid="ai-model-license-liver_lesions"]')
        ?.textContent,
    ).toContain("Apache-2.0")

    // Trigger Core ai.runSegmentation -> verify live mid-flight SSE 45% BEFORE completion and ZERO premature GET!
    const runBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="local-ai-seg-run-btn"]',
    )
    expect(runBtn).not.toBeNull()
    await act(async () => {
      runBtn!.click()
    })
    await flushUi(60)

    expect(sseOpenCount).toBe(1)
    expect(getJobCallCount).toBe(0)
    expect(
      container.querySelector('[data-testid="ai-job-sse-progress"]')?.textContent,
    ).toContain("45%")

    // Deliver job.succeeded on the SAME SSE connection (still sseOpenCount === 1, no reconnect loop!)
    await act(async () => {
      pushSseCompletion()
    })
    await flushUi(80)

    expect(sseOpenCount).toBe(1)
    expect(getJobCallCount).toBe(1)
    expect(runRequestedPayload).not.toBeNull()
    expect(onCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "liver_lesions",
        predictionStatus: "ok",
        segmentationRef: { id: "seg-ai-new-591", revision: 1 },
      }),
    )

    // 5-stage progress + explicit dual governance actions (NO auto-approve!)
    expect(
      container.querySelector('[data-testid="ai-job-5stage-bar"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="ai-completed-candidate-card"]'),
    ).not.toBeNull()
    const adoptBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="ai-adopt-to-draft-btn"]',
    )
    const reviewBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="ai-submit-review-btn"]',
    )
    expect(adoptBtn?.textContent).toContain("采用到草稿精修")
    expect(reviewBtn?.textContent).toContain("提交人工审核")

    await act(async () => {
      adoptBtn!.click()
    })
    await flushUi(30)
    expect(onAdopt).toHaveBeenCalledWith(
      { id: "seg-ai-new-591", revision: 1 },
      "肝脏病灶专检模型 (Dataset 591)",
    )

    await act(async () => {
      reviewBtn!.click()
    })
    await flushUi(30)
    expect(onSubmitReview).toHaveBeenCalledWith(
      { id: "seg-ai-new-591", revision: 1 },
      "肝脏病灶专检模型 (Dataset 591)",
    )
  })

  it("renders calm empty-prediction banner outside canvas with 3 chips, multi-model comparison (max 2), and Space quick-peek", async () => {
    const study = makeStudy()
    const aiListOut = makeMockAiListOutput()
    const emptyResult: AiRunSegmentationOutput = AiRunSegmentationOutputSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: "ws-b5-studio",
      projectId: study.projectId,
      volume: study.volumeRef,
      modelId: "liver_vessels",
      displayName: "AI 008",
      providerId: "uv-python",
      backend: "heuristic-smoke",
      deviceUsed: "cpu",
      fellBackToCpu: false,
      resultMode: "derived-segmentation-set",
      predictionStatus: "empty",
      segmentation: { id: "seg-empty-0007", revision: 1 },
      draftId: null,
      submitJobId: "job-submit-empty",
      segmentCount: 1,
      nonEmptySegmentCount: 0,
      emptySegmentCount: 1,
      segments: [
        {
          segmentId: "pred-liver-tumor",
          segmentNumber: 1,
          label: "AI Liver Tumor",
          empty: true,
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxIjk: null,
          logicalMaskSha256: MOCK_SHA,
          objectDigestSha256: MOCK_SHA,
        },
      ],
      surfaceRefs: [],
      durationMs: 120,
      runId: null,
    })

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/v1/artifacts/vol-liver-ct/revisions/1")) {
        const byteLen = 8 * 8 * 8 * 2
        const volPayload = {
          schemaVersion: SCHEMA_VERSION,
          kind: "volume",
          grid: study.regularGrid,
          arrayDescriptor: {
            schemaVersion: SCHEMA_VERSION,
            dtype: "int16",
            endianness: "little",
            memoryOrder: "zyx",
            storageOrder: "x-fastest",
            shapeZYX: [8, 8, 8],
            byteOffset: 0,
            byteLength: byteLen,
          },
          modality: "CT",
          intensityUnit: "HU",
          rescaleSlope: 1,
          rescaleIntercept: 0,
        }
        const volAsset = {
          assetId: "asset-vol-ct",
          sha256: MOCK_SHA,
          mediaType: "application/octet-stream",
          byteLength: byteLen,
        }
        const prov = {
          operationId: "study.import",
          operationVersion: "1.0.0",
          engineVersion: "0.1.0",
          parametersHash: MOCK_SHA,
          actorId: "clinician",
          createdAt: MOCK_TIME,
        }
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "artifacts.getRevision",
            data: {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: "ws-b5-studio",
              projectId: study.projectId,
              artifactRef: { id: "vol-liver-ct", revision: 1 },
              artifact: {
                schemaVersion: SCHEMA_VERSION,
                workspaceId: "ws-b5-studio",
                projectId: study.projectId,
                id: "vol-liver-ct",
                kind: "volume",
                name: study.name,
                latestRevision: 1,
                approvedRevision: null,
                createdAt: MOCK_TIME,
                updatedAt: MOCK_TIME,
              },
              revision: {
                schemaVersion: SCHEMA_VERSION,
                workspaceId: "ws-b5-studio",
                projectId: study.projectId,
                id: "vol-liver-ct",
                artifactId: "vol-liver-ct",
                revision: 1,
                kind: "volume",
                name: study.name,
                parentRevision: null,
                restoredFrom: null,
                contentSha256: MOCK_SHA,
                sources: [],
                assets: [volAsset],
                assetBindings: [{ role: "volume-data", asset: volAsset }],
                payload: volPayload,
                provenance: prov,
                createdAt: MOCK_TIME,
              },
              payload: volPayload,
              assets: [volAsset],
              sources: [],
              provenance: prov,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/v1/assets/asset-vol-ct")) {
        const volBytes = new Uint8Array(8 * 8 * 8 * 2)
        const headers = new Headers(init?.headers)
        const range = headers.get("range")
        if (range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range)
          if (m) {
            const start = Number(m[1])
            const end = Math.min(volBytes.byteLength - 1, Number(m[2]))
            const chunk = volBytes.subarray(start, end + 1)
            return new Response(chunk, {
              status: 206,
              headers: {
                "content-type": "application/octet-stream",
                "content-length": String(chunk.byteLength),
                "content-range": `bytes ${start}-${end}/${volBytes.byteLength}`,
              },
            })
          }
        }
        return new Response(volBytes, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(volBytes.byteLength),
          },
        })
      }
      if (url.includes("/operations/ai.listModels")) {
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "ai.listModels",
            operationVersion: "1.0.0",
            data: aiListOut,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/operations/ai.runSegmentation")) {
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "ai.runSegmentation",
            operationVersion: "1.0.0",
            jobId: "job-empty-0007",
            status: "queued",
            replayed: false,
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/v1/events")) {
        return makeSseResponse([
          makeValidSseFrame({
            sequence: 1,
            eventType: "job.succeeded",
            workspaceId: "ws-b5-studio",
            projectId: study.projectId,
            jobId: "job-empty-0007",
            operationId: "ai.runSegmentation",
            payload: {
              jobId: "job-empty-0007",
              status: "succeeded",
            },
          }),
        ])
      }
      if (url.includes("/v1/jobs/job-empty-0007")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              schemaVersion: SCHEMA_VERSION,
              jobId: "job-empty-0007",
              workspaceId: "ws-b5-studio",
              projectId: study.projectId,
              actorId: "clinician",
              operationId: "ai.runSegmentation",
              operationName: "ai.runSegmentation",
              operationVersion: "1.0.0",
              idempotencyKey: "k-empty",
              inputHash: MOCK_SHA,
              status: "succeeded",
              progress: {
                percent: 100,
                phase: "done",
                message: "完成",
                updatedAt: MOCK_TIME,
              },
              result: emptyResult,
              receipt: null,
              error: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
              completedAt: MOCK_TIME,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/operations/")) {
        const opName = url.split("/operations/")[1]?.split("?")[0] ?? "op"
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: opName,
            operationVersion: "1.0.0",
            data: {
              schemaVersion: SCHEMA_VERSION,
              items: [],
              comments: [],
              reviews: [],
              scenes: [],
              landmarks: [],
              meshes: [],
              measurements: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({ ok: true, items: [], artifacts: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    const connection: StudioConnectionConfig = {
      baseUrl: "http://127.0.0.1:43199",
      token: "tok-b5",
      workspaceId: "ws-b5-studio",
    }
    const client = createStudioClient(connection, mockFetch)
    const onCreateDraft = vi.fn(
      async (_s: StudioStudyItem, segId: string, segRev: number): Promise<DraftRecord> => ({
        schemaVersion: SCHEMA_VERSION,
        draftId: "draft-from-empty",
        workspaceId: "ws-b5-studio",
        projectId: study.projectId,
        artifactId: segId,
        base: { id: segId, revision: segRev },
        head: { id: segId, revision: segRev },
        status: "open",
        createdBy: "clinician",
        createdAt: MOCK_TIME,
        updatedAt: MOCK_TIME,
      }),
    )

    function Harness() {
      const [sheetOpen, setSheetOpen] = React.useState(true)
      return (
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-b5-studio"
          study={study}
          sliceIndex={2}
          activeDraftId={null}
          connection={connection}
          fetchImpl={mockFetch}
          localAiSegSheetOpen={sheetOpen}
          onLocalAiSegSheetOpenChange={setSheetOpen}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={onCreateDraft}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />
      )
    }

    await act(async () => {
      root.render(<Harness />)
    })
    await flushUi(80)

    // Run empty-prediction AI segmentation via sheet
    const runBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="local-ai-seg-run-btn"]',
    )
    expect(runBtn).not.toBeNull()
    await act(async () => {
      runBtn!.click()
    })
    await flushUi(120)

    // Close the AI sheet dialog so canvas & comparison controls are unobstructed
    const closeSheetBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="local-ai-seg-sheet"] button[aria-label="关闭"]',
    )
    if (closeSheetBtn) {
      await act(async () => {
        closeSheetBtn.click()
      })
      await flushUi(30)
    }

    // Verify calm amber empty-prediction banner is rendered OUTSIDE [data-testid="medical-canvas"]!
    const banner = container.querySelector<HTMLElement>(
      '[data-testid="ai-empty-prediction-banner"]',
    )
    const canvas = container.querySelector<HTMLElement>(
      '[data-testid="medical-canvas"]',
    )
    expect(banner).not.toBeNull()
    expect(canvas).not.toBeNull()
    expect(canvas!.contains(banner!)).toBe(false)
    expect(banner!.textContent).toContain("未检出病灶")

    // Verify all 3 quick chips exist and work
    const try591Chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="ai-empty-try-591-chip"]',
    )
    const compareChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="ai-empty-compare-chip"]',
    )
    const draftChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="ai-empty-create-draft-chip"]',
    )
    expect(try591Chip).not.toBeNull()
    expect(compareChip).not.toBeNull()
    expect(draftChip).not.toBeNull()

    // Click [新建草稿] chip -> drafts from the empty AI prediction segmentationRef (`seg-empty-0007`)!
    await act(async () => {
      draftChip!.click()
    })
    await flushUi(40)
    expect(onCreateDraft).toHaveBeenCalledWith(
      expect.anything(),
      "seg-empty-0007",
      1,
    )

    // Click [叠加对比] chip -> opens comparison popover in Inspector layers tab
    await act(async () => {
      compareChip!.click()
    })
    await flushUi(40)
    const popover = container.querySelector(
      '[data-testid="comparison-overlay-popover"]',
    )
    expect(popover).not.toBeNull()

    // Pin 2 segmentations -> 3rd option becomes disabled (max 2 overlays!)
    const opt008 = container.querySelector<HTMLButtonElement>(
      '[data-testid="comparison-option-seg-ai-008"]',
    )
    const opt591 = container.querySelector<HTMLButtonElement>(
      '[data-testid="comparison-option-seg-ai-591"]',
    )
    const opt297 = container.querySelector<HTMLButtonElement>(
      '[data-testid="comparison-option-seg-ai-297"]',
    )
    expect(opt008).not.toBeNull()
    expect(opt591).not.toBeNull()
    expect(opt297).not.toBeNull()

    await act(async () => {
      opt008!.click()
    })
    await act(async () => {
      opt591!.click()
    })
    await flushUi(40)

    expect(opt008!.getAttribute("data-pinned")).toBe("true")
    expect(opt591!.getAttribute("data-pinned")).toBe("true")
    expect(opt297!.disabled).toBe(true)

    // Quantitative metrics cards displayed for both pinned segmentations
    expect(
      container.querySelector('[data-testid="comparison-metrics-seg-ai-008"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="comparison-vol-delta-seg-ai-591"]')
        ?.textContent,
    ).toContain("mL")

    // Viewport receives comparisonOverlay with 2 entries and responds to Space quick-peek!
    const primaryViewport = container.querySelector<HTMLElement>(
      '[data-testid="mpr-viewport-axial"]',
    )
    expect(primaryViewport?.getAttribute("data-comparison-count")).toBe("2")
    expect(primaryViewport?.getAttribute("data-comparison-peek-hidden")).toBe(
      "false",
    )

    // Hold Space -> hides comparison overlays; release Space -> restores!
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }),
      )
    })
    expect(primaryViewport?.getAttribute("data-comparison-peek-hidden")).toBe(
      "true",
    )
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }),
      )
    })
    expect(primaryViewport?.getAttribute("data-comparison-peek-hidden")).toBe(
      "false",
    )

    // Toggle synchronized side-by-side multi-model comparison!
    const sbsToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="comparison-side-by-side-toggle"]',
    )
    expect(sbsToggle).not.toBeNull()
    await act(async () => {
      sbsToggle!.click()
    })
    await flushUi(40)
    expect(
      container.querySelector('[data-testid="comparison-side-by-side-stage"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="comparison-sbs-primary-viewport"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="comparison-sbs-compared-viewport"]'),
    ).not.toBeNull()
    // Switch back to overlay mode
    await act(async () => {
      sbsToggle!.click()
    })
    await flushUi(30)

    // Click [尝试 591 病灶模型] chip -> reopens sheet pre-selected to liver_lesions!
    await act(async () => {
      try591Chip!.click()
    })
    await flushUi(60)
    expect(
      container.querySelector('[data-testid="local-ai-seg-sheet"]'),
    ).not.toBeNull()
  })

  it("renders multi-source simultaneous 3D surfaces grouped by source segmentation in Surface3DPanel", async () => {
    const makeMesh = (
      id: string,
      sourceSeg: ArtifactRef,
      segmentId: string,
      label: string,
    ): StudioFormalMeshRecord => ({
      key: `${id}@1`,
      meshRef: { id, revision: 1 },
      meshRole: "formal",
      name: `${label} 3D`,
      sourceSegmentation: sourceSeg,
      segmentId,
      segmentNumber: 1,
      segmentLabel: label,
      vertexCount: 3,
      triangleCount: 1,
      boundsLPS: { minLPS: [-10, -10, -10], maxLPS: [10, 10, 10] },
      meshAssetId: `asset-${id}`,
      meshSha256: MOCK_SHA,
      sourceMaskVoxelCount: 120,
      sourceMaskVolumeMm3: 1200,
      sourceMaskVolumeMl: 1.2,
      parameters: {
        smoothingIterations: 0,
        decimationTargetReduction: 0,
      },
      createdAt: MOCK_TIME,
    })

    const fakeGeom: ParsedMsbgSurface = {
      version: 1,
      vertexCount: 3,
      triangleCount: 1,
      flags: 0,
      vertices: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
    }

    const meshRef = makeMesh(
      "mesh-ref-1",
      { id: "seg-ref", revision: 1 },
      "seg-1-liver",
      "Ref Liver",
    )
    const meshAi = makeMesh(
      "mesh-ai-591",
      { id: "seg-ai-591", revision: 1 },
      "pred-liver-lesions",
      "AI 591 Lesion",
    )

    await act(async () => {
      root.render(
        <Surface3DPanel
          activeSourceRef={{ id: "seg-ref", revision: 1 }}
          displayedMesh={meshRef}
          allLoadedMeshes={[meshRef, meshAi]}
          meshGeometryByKey={{
            [meshRef.key]: fakeGeom,
            [meshAi.key]: fakeGeom,
          }}
          segmentLayers={[
            {
              segmentId: "seg-1-liver",
              segmentNumber: 1,
              label: "Ref Liver",
              visible: true,
              opacity: 0.4,
              colorRgb: [34, 197, 94],
            },
          ]}
          crosshairWorldLPS={[0, 0, 0]}
          cameraOrbit={{ azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 }}
          isInspectedHistorical={false}
          isReconstructing={false}
          canReconstruct
          onCameraOrbitChange={() => {}}
          onTriggerReconstruct={() => {}}
          onReturnToCurrentMesh={() => {}}
        />,
      )
    })

    const panel = container.querySelector<HTMLElement>(
      '[data-testid="surface-3d-panel"]',
    )
    expect(panel).not.toBeNull()
    expect(panel!.getAttribute("data-source-count")).toBe("2")
    expect(
      container.querySelector('[data-testid="surface-3d-source-chips"]'),
    ).not.toBeNull()
  })

  it("reconnects to an in-flight Core AI job on study mount/reload with sheet closed, restoring topbar progress pill and inline cancel", async () => {
    const study = makeStudy()
    let cancelCalled = false

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/operations/workspace.inspect")) {
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: "workspace.inspect",
            operationVersion: "1.0.0",
            data: {
              schemaVersion: SCHEMA_VERSION,
              protocolVersion: 1,
              workspaceId: "ws-b5-studio",
              workspace: {
                schemaVersion: SCHEMA_VERSION,
                workspaceId: "ws-b5-studio",
                createdAt: MOCK_TIME,
                sqlite: {
                  driver: "node:sqlite",
                  sqliteVersion: "3.47.0",
                  schemaUserVersion: 12,
                  foreignKeysEnabled: true,
                  journalMode: "wal",
                  synchronousMode: "NORMAL",
                  busyTimeoutMs: 5000,
                },
                appliedMigrations: [
                  { version: 12, name: "v12_ai_model_configs", appliedAt: MOCK_TIME },
                ],
                layout: {
                  databaseFile: "core.sqlite",
                  assetsDir: "assets/sha256",
                  stagingDir: "staging",
                  cacheDir: "cache/derived",
                  exportsDir: "exports",
                },
              },
              projects: [],
              totalProjectCount: 0,
              nextProjectCursor: null,
              activeJobs: [
                {
                  schemaVersion: SCHEMA_VERSION,
                  jobId: "job-inflight-reconnect",
                  workspaceId: "ws-b5-studio",
                  projectId: study.projectId,
                  actorId: "clinician",
                  operationId: "ai.runSegmentation",
                  operationName: "ai.runSegmentation",
                  operationVersion: "1.0.0",
                  idempotencyKey: "k-reconn",
                  inputHash: MOCK_SHA,
                  status: "running",
                  progress: {
                    percent: 62,
                    phase: "inferring",
                    message: "AI 推理中 (62%)",
                    updatedAt: MOCK_TIME,
                  },
                  result: null,
                  receipt: null,
                  error: null,
                  createdAt: MOCK_TIME,
                  updatedAt: MOCK_TIME,
                  completedAt: null,
                },
              ],
              availableOperationIds: [
                "ai.listModels",
                "ai.runSegmentation",
                "annotation.applyStroke",
              ],
              latestEventSequence: 5,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/v1/jobs/job-inflight-reconnect/cancel")) {
        cancelCalled = true
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              schemaVersion: SCHEMA_VERSION,
              jobId: "job-inflight-reconnect",
              workspaceId: "ws-b5-studio",
              projectId: study.projectId,
              actorId: "clinician",
              operationId: "ai.runSegmentation",
              operationName: "ai.runSegmentation",
              operationVersion: "1.0.0",
              idempotencyKey: "k-reconn",
              inputHash: MOCK_SHA,
              status: "cancelling",
              progress: {
                percent: 62,
                phase: "cancelling",
                message: "取消中",
                updatedAt: MOCK_TIME,
              },
              result: null,
              receipt: null,
              error: null,
              createdAt: MOCK_TIME,
              updatedAt: MOCK_TIME,
              completedAt: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/v1/events")) {
        // Keep SSE open until abort so job remains active during test
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.close()
              } catch {
                // ignore
              }
            })
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      }
      if (url.includes("/operations/")) {
        const opName = url.split("/operations/")[1]?.split("?")[0] ?? "op"
        return new Response(
          JSON.stringify({
            ok: true,
            operationId: opName,
            operationVersion: "1.0.0",
            data: {
              schemaVersion: SCHEMA_VERSION,
              items: [],
              comments: [],
              reviews: [],
              scenes: [],
              landmarks: [],
              meshes: [],
              measurements: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ ok: true, items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    const connection: StudioConnectionConfig = {
      baseUrl: "http://127.0.0.1:43199",
      token: "tok-b5",
      workspaceId: "ws-b5-studio",
    }
    const client = createStudioClient(connection, mockFetch)

    await act(async () => {
      root.render(
        <StudyWorkspaceView
          client={client}
          workspaceId="ws-b5-studio"
          study={study}
          sliceIndex={2}
          activeDraftId={null}
          connection={connection}
          fetchImpl={mockFetch}
          localAiSegSheetOpen={false}
          onSliceChange={() => {}}
          onSelectDraft={() => {}}
          onCreateDraft={async () => {
            throw new Error("unused")
          }}
          onOpenImportSeg={() => {}}
          onReturnToProject={() => {}}
          onRefreshStudy={async () => {}}
        />,
      )
    })
    await flushUi(100)

    // Sheet is CLOSED, yet topbar pill shows live 62% progress AND inline cancel button!
    expect(container.querySelector('[data-testid="local-ai-seg-sheet"]')).toBeNull()
    const topbarBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="study-local-ai-seg-btn"]',
    )
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="study-local-ai-cancel-btn"]',
    )
    expect(topbarBtn?.textContent).toContain("62%")
    expect(cancelBtn).not.toBeNull()

    await act(async () => {
      cancelBtn!.click()
    })
    await flushUi(50)
    expect(cancelCalled).toBe(true)
  })
})
