/**
 * Independent Collapsible & Drag-Resizable Right-Sidebar Agent for Medical Spatial Studio.
 *
 * Full ClinMesh `feat/platform-agent-orchestration` parity:
 * - Independent rightmost drawer (320–680px drag-resizable, 48vw wide mode, floating running pill when collapsed)
 * - Strict `scopeKey` isolation per `(workspaceId, projectId, volumeRef)`
 * - ClinMesh Context System: circular SVG `StudioContextOccupancyRing` in composer footer +
 *   wide two-column `StudioContextInspectorOverlay` (8-category composition bar, interactive
 *   cumulative/delta model-call timeline, filterable context events, searchable full Context Browser)
 * - Full-Platform UI & Function Orchestration: operates on nearly EVERY Studio view, dialog, theme,
 *   hanging layout, W/L, slice/plane/zoom/tool, segment visibility/opacity/focus, 3D Fresnel style & camera,
 *   Core volume/scene/landmark/reconstruct/draft actions, plus live DOM control click with visual
 *   `StudioAgentPresenceOverlay` highlights and explicit human ApprovalCard gates!
 * - Supports BOTH real OpenAI-compatible / Ollama multi-step function calling AND zero-key offline orchestration.
 */
import * as React from "react"
import {
  ArrowDownIcon,
  BellRingIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  CpuIcon,
  CrosshairIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitForkIcon,
  ImagePlusIcon,
  LayersIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  MessageSquareQuoteIcon,
  Minimize2Icon,
  MoreHorizontalIcon,
  PanelRightCloseIcon,
  QuoteIcon,
  RefreshCwIcon,
  SendHorizontalIcon,
  Settings2Icon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  WrenchIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react"
import {
  AgentRuntimeError,
  redactSecrets,
  type AgentSessionEvent,
  type EgressAuthorizationPolicy,
  type HostToolDefinition,
  type ToolApprovalRecord,
} from "@medical-spatial/agent-sdk"
import {
  AiRunSegmentationOutputSchema,
  parseVerifiedOpenArtifactReceipt,
  sanitizePublicMessage,
  type AgentChatImageAttachment,
  type LlmLocalProviderSummary,
  type OpenArtifactPendingWake,
  type OpenArtifactStatusResponse,
  type StudioAgentPersistedTurn,
  type StudioAgentSessionDetail,
  type StudioAgentSessionSearchMatch,
  type StudioAgentSessionSummary,
  type VerifiedOpenArtifactReceipt,
} from "@medical-spatial/contracts"
import type { AgentAction } from "@ui-sdk/react/agent"
import { createStudioClient } from "@/lib/studio-core"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { StudioAgentHistoryMenu } from "@/components/agent/StudioAgentHistoryMenu"
import { StudioContextInspectorOverlay } from "@/components/agent/StudioContextInspectorOverlay"
import { StudioContextOccupancyRing } from "@/components/agent/StudioContextOccupancyRing"
import { StudioMarkdownRenderer } from "@/components/agent/StudioMarkdownRenderer"
import {
  AgentLiveJobCard,
  type AgentLiveJobState,
} from "@/components/agent/AgentLiveJobCard"
import { StudioModelPicker } from "@/components/agent/StudioModelPicker"
import { StudioThinkingPicker } from "@/components/agent/StudioThinkingPicker"
import {
  StudioWaitingLine,
  type StudioWaitingPhase,
} from "@/components/agent/StudioWaitingLine"
import {
  OpenArtifactCard,
  openArtifactTypeIcon,
  type OpenArtifactCardTarget,
} from "@/components/open-artifact/OpenArtifactCard"
import type { StudioSettingsSectionId } from "@/components/settings/SettingsLayoutPrimitives"
import { fetchLlmProviderCatalog } from "@/lib/studio-agent-providers-api"
import {
  deleteStudioAgentSession,
  dismissStudioOpenArtifactWake,
  exportStudioAgentSessionMarkdown,
  forkStudioAgentSession,
  getStudioAgentSession,
  listStudioAgentSessions,
  renameStudioAgentSession,
  saveStudioAgentSession,
} from "@/lib/studio-agent-sessions-api"
import {
  attachOpenArtifactSession,
  callOpenArtifactTool,
  findOpenArtifactTypeMeta,
  formatOpenArtifactTypeLabel,
  getOpenArtifactStatus,
  listOpenArtifactFiles,
  openOpenArtifact,
  readOpenArtifactFile,
  setOpenArtifactSessionStatus,
  subscribeOpenArtifactEvents,
  writeOpenArtifactFile,
} from "@/lib/studio-open-artifact-api"
import { StudioAgentSessionStorage } from "@/lib/studio-pi-orchestrator"
import {
  DEFAULT_STUDIO_SIDEBAR_EGRESS_POLICY,
  compactSidebarRuntimeSession,
  dismissSidebarPendingApprovals,
  runStudioSidebarAgentTurn,
} from "@/lib/studio-sidebar-agent-runtime"
import {
  getStudioUiSdkAgent,
  type StudioUiSdkAgentController,
} from "@/ui-bridge/ui-sdk-agent"
import {
  formatActiveAgentEngineBadge,
  updateStudioAgentSettings,
  useStudioSettings,
  type StudioAgentSettings,
} from "@/lib/studio-settings-store"
import { useStudioBranding } from "@/lib/studio-branding-store"
import type { StudioConnectionConfig } from "@/lib/studio-types"
import {
  STUDIO_PLATFORM_TOOL_DEFINITIONS,
  buildScopeKey,
  estimateTextTokens,
  type Camera3DPresetId,
  type ContextItemKind,
  type InspectedSliceResult,
  type StudioAgentPresenceState,
  type StudioAgentUiCommand,
  type StudioContextEventRecord,
  type StudioContextItem,
  type StudioModelCallRecord,
  type StudioPlatformViewContext,
  type StudioUiCommandExecutionResult,
  type StudyHangingLayout,
  type StudyInspectorTabId,
} from "@/lib/studio-agent-orchestration"
import type { SurfaceRenderStyle } from "@medical-spatial/imaging/surface-viewport"

const WIDTH_STORAGE_KEY = "ms-studio-agent-sidebar-width"
const DEFAULT_SIDEBAR_WIDTH = 388
const MIN_SIDEBAR_WIDTH = 320
const MAX_SIDEBAR_WIDTH = 600
const DEFAULT_CONTEXT_WINDOW = 128_000

const SYSTEM_PROMPT_TEXT = [
  "你是 Medical Spatial Studio 的全平台自主空间影像智能助手（遵循 ClinMesh Platform Agent Orchestration 架构）。",
  "",
  "### 核心操作与临床空间 Skills（必须严格遵循）：",
  "1. **零基/一基切层换算规范（防 off-by-one 错误）**：`PlatformViewContext.study.sliceIndex` 以及所有工具参数（`ui_set_slice`、`vision_inspect_slice`、`vision_inspect_multislice`）中的 `sliceIndex` 均为 **0-based（从 0 开始）**；面向用户汇报时必须换算为 **1-based（第 `sliceIndex + 1` / `sliceCount` 层）**。例如用户说「看第 60 层」，调用工具时 `sliceIndex` 应传 `59`。",
  "2. **自主视觉读片 Skill（放权看图，勿让用户截屏）**：当用户询问当前 CT 画面、病灶特征、解剖结构或说「帮我看一下 / 能看到吗」时，直接自主调用 `vision_inspect_slice` 或 `vision_inspect_multislice`（查看肝脏病灶优先选 `windowPreset: \"liver\"`，肺结节选 `lung`，常规腹部选 `abdomen`，骨骼选 `bone`）查看真实 CT 像素；绝不要让用户手动截屏或调窗，严禁编造图像中未显示的病灶或测量值。",
  "3. **自主 AI 模型加载、权重下载与推理 Skill**：",
  "   - 当用户要求识别/分割病灶、血管、肝段、肺结节或运行指定模型时，**第一步先调用 `ai_list_local_models`** 获取当前所有模型的用户自定义显示名称（`displayName`）、启用状态（`enabled`）、默认模型、权重就绪状态（`weightsReady`）与 GPU 运行时状态。",
  "   - 对话中始终使用用户配置的 `displayName` 指代模型，**禁止主动泄露或拼接底层框架/英文算法名**（除非用户明确追问底层实现）；若用户指定了某个自定义名称，精准匹配对应的 `modelId`。",
  "   - 若 `totalsegmentatorInstalled === false`，直接调用 `ai_install_local_runtime` 引导一键安装，不要只回复“没有环境”。",
  "   - 若用户要求下载权重，调用 `ai_download_model_weights`；若要求自动分割/推理，直接调用 `ai_run_local_segmentation`（权重未缓存时推理服务会自动按需下载并流式展示进度）。当推理完成后，严格基于工具返回的真实检出结构列表（体素数/体积/3D 表面数）汇报，必要时可继续调用 `vision_inspect_slice` 复核分割轮廓质量。",
  "4. **多分割版本与平台操控 Skill**：当前检查若存在多份分割（见 `PlatformViewContext.study.segmentations`），可用 `ui_select_segmentation` 在不同模型结果间切换；若尚未进入阅片页而用户指定病例，先调用 `ui_open_study` 打开再执行后续操作；所有界面/挂片/窗宽/切层/图层/3D/主题操作直接原子执行。",
  "5. **回复风格**：使用清晰、精炼的中文 GFM Markdown（标题、要点列表、必要时数据表格）输出结果，所有数值、坐标与结构名称严格对齐实时上下文与工具回执。",
].join("\n")

interface InspectedThumbnailItem {
  readonly dataUrl: string
  readonly caption: string
  readonly plane: "axial" | "coronal" | "sagittal"
  readonly sliceIndex: number
  readonly windowWidth: number
  readonly windowLevel: number
}

interface WorkProcessStep {
  readonly id: string
  readonly tool: string
  readonly domain: "ui-bridge" | "core-read" | "compute" | "llm" | "vision"
  readonly summary: string
  readonly ok: boolean
  readonly durationMs: number
  readonly thumbnails?: readonly InspectedThumbnailItem[]
}

interface AgentApprovalPayload {
  readonly id: string
  readonly runtimeApprovalId?: string
  readonly title: string
  readonly commandSummary: string
  readonly reason: string
  readonly status: "pending" | "approved" | "rejected"
  readonly onApproveCommand?: StudioAgentUiCommand
  readonly onApproveInstallRuntime?: boolean
  readonly onApproveSegmentation?: {
    readonly modelId: string
    readonly modelDisplayName?: string
    readonly backend?: "totalsegmentator" | "heuristic-smoke" | "http"
    readonly device?: "auto" | "gpu" | "cpu"
    readonly autoReconstruct3d?: boolean
  }
  readonly jobProgress?: AgentLiveJobState
}

function safeSidebarErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback
  return sanitizePublicMessage(redactSecrets(raw || fallback), fallback)
}

function buildApprovalPayloadFromRuntimeRecord(
  record: ToolApprovalRecord,
  viewContext: StudioPlatformViewContext,
): AgentApprovalPayload {
  let parsedArgs: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(record.argumentsJson)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      parsedArgs = parsed as Record<string, unknown>
    }
  } catch {
    parsedArgs = {}
  }

  if (record.toolName === "ai_install_local_runtime") {
    const reason =
      typeof parsedArgs.reason === "string" && parsedArgs.reason.trim()
        ? sanitizePublicMessage(redactSecrets(parsedArgs.reason.trim()), "通过本机 uv 安装深度学习推理环境。")
        : "通过本机 uv 自动安装深度学习分割推理环境（支持 CUDA GPU 加速）。"
    return {
      id: `apr-rt-${record.approvalId}`,
      runtimeApprovalId: record.approvalId,
      title: "一键安装本地 AI 分割推理环境",
      commandSummary: "POST /v1/cases/models/install-runtime · uv sync --extra ai",
      reason,
      status: "pending",
      onApproveInstallRuntime: true,
    }
  }

  if (record.toolName === "ai_run_local_segmentation") {
    const rawModel =
      typeof parsedArgs.modelId === "string" && parsedArgs.modelId.trim()
        ? parsedArgs.modelId.trim()
        : "liver_vessels"
    const backend =
      parsedArgs.backend === "heuristic-smoke" ||
      parsedArgs.backend === "http" ||
      parsedArgs.backend === "totalsegmentator"
        ? parsedArgs.backend
        : undefined
    const device =
      parsedArgs.device === "gpu" ||
      parsedArgs.device === "cpu" ||
      parsedArgs.device === "auto"
        ? parsedArgs.device
        : "auto"
    const autoReconstruct3d =
      typeof parsedArgs.autoReconstruct3d === "boolean"
        ? parsedArgs.autoReconstruct3d
        : true
    const reason =
      typeof parsedArgs.reason === "string" && parsedArgs.reason.trim()
        ? sanitizePublicMessage(redactSecrets(parsedArgs.reason.trim()), "执行本地 AI 自动分割。")
        : `在当前检查「${viewContext.study?.name ?? "当前 CT"}」上加载模型「${rawModel}」并执行自动分割${autoReconstruct3d ? "与 3D 表面重建" : ""}。`
    return {
      id: `apr-seg-${record.approvalId}`,
      runtimeApprovalId: record.approvalId,
      title: `本地 AI 自动分割 · ${rawModel}`,
      commandSummary: `POST /v1/cases/models/segment · model=${rawModel} · backend=${backend ?? "default"} · device=${device}`,
      reason,
      status: "pending",
      onApproveSegmentation: {
        modelId: rawModel,
        ...(backend ? { backend } : {}),
        device,
        autoReconstruct3d,
      },
    }
  }

  const translated = translateToolCallToCommands(record.toolName, parsedArgs, viewContext)
  return {
    id: `apr-llm-${record.approvalId}`,
    runtimeApprovalId: record.approvalId,
    title: translated.approvalTitle ?? record.toolName,
    commandSummary: `${record.toolName}(${sanitizePublicMessage(redactSecrets(record.argumentsJson), "{}")})`,
    reason: "该操作涉及 Core 计算重建或医学草稿写入，按安全策略需人工确认批准。",
    status: "pending",
    ...(translated.cmds[0] ? { onApproveCommand: translated.cmds[0] } : {}),
  }
}

interface AgentArtifactPayload {
  readonly id: string
  readonly title: string
  readonly subtitle: string
  readonly badge: string
  readonly command: StudioAgentUiCommand
}

interface AgentChatTurn {
  readonly id: string
  readonly role: "user" | "assistant"
  readonly text: string
  readonly timestamp: string
  readonly images?: readonly AgentChatImageAttachment[]
  readonly thinkingText?: string
  readonly workSteps?: readonly WorkProcessStep[]
  readonly liveJob?: AgentLiveJobState
  readonly approval?: AgentApprovalPayload
  readonly artifact?: AgentArtifactPayload
  readonly openArtifacts?: readonly VerifiedOpenArtifactReceipt[]
  readonly callId?: string
  readonly streaming?: boolean
  readonly startedAtMs?: number
  readonly ttftMs?: number
  readonly tokensPerSecond?: number
  readonly durationMs?: number
  readonly providerLabel?: string
  readonly modelLabel?: string
}

async function readImageFileAsDataUrl(file: File): Promise<AgentChatImageAttachment | null> {
  if (!file.type.startsWith("image/")) return null
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = () => {
      const rawUrl = typeof reader.result === "string" ? reader.result : null
      if (!rawUrl) {
        resolve(null)
        return
      }
      if (typeof Image === "undefined" || typeof document === "undefined") {
        resolve({ dataUrl: rawUrl, label: file.name || "上传图片" })
        return
      }
      const img = new Image()
      img.onerror = () => resolve({ dataUrl: rawUrl, label: file.name || "上传图片" })
      img.onload = () => {
        const maxDim = 1024
        const scale = Math.min(1, maxDim / Math.max(1, img.width, img.height))
        if (scale >= 0.98 && rawUrl.length <= 1_800_000) {
          resolve({ dataUrl: rawUrl, label: file.name || "上传图片" })
          return
        }
        try {
          const canvas = document.createElement("canvas")
          canvas.width = Math.max(1, Math.round(img.width * scale))
          canvas.height = Math.max(1, Math.round(img.height * scale))
          const ctx = canvas.getContext("2d")
          if (!ctx) {
            resolve({ dataUrl: rawUrl, label: file.name || "上传图片" })
            return
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          const compressed = canvas.toDataURL("image/jpeg", 0.88)
          resolve({ dataUrl: compressed, label: file.name || "上传图片" })
        } catch {
          resolve({ dataUrl: rawUrl, label: file.name || "上传图片" })
        }
      }
      img.src = rawUrl
    }
    reader.readAsDataURL(file)
  })
}

function extractSteppedLines(thinkingText: string): readonly string[] {
  const lines = thinkingText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  return lines.slice(-2).map((l) => (l.length > 88 ? `${l.slice(0, 87)}…` : l))
}

interface ScopedAgentSession {
  readonly id: string
  readonly title: string
  readonly scopeKey?: string
  readonly forkedFrom?: string
  readonly turns: readonly AgentChatTurn[]
  readonly compactedSummary: string | null
  readonly modelCalls: readonly StudioModelCallRecord[]
  readonly contextEvents: readonly StudioContextEventRecord[]
  readonly pendingOpenArtifactWakes?: readonly OpenArtifactPendingWake[]
  readonly updatedAt?: string
  readonly createdAt?: string
}

const OPEN_ARTIFACT_SYSTEM_PROMPT_GUIDANCE = [
  "## Open Artifacts 协作画布能力（已连接本机守护进程）",
  "当用户要求制作演示文稿（slides/PPT）、电子表格（sheets/Excel）、协同长文档（docs/Word）、数据看板（data）、无限白板（whiteboard）、界面画板（design）、动态短片（motion）或交互网页（page）时，你可以直接调用 Open Artifacts 工具完成：",
  "1. 首次创建前可调用 `Artifact({ action: \"quickstart\", intent: \"...\" })` 了解类型规范，随后调用 `Artifact({ action: \"publish\", type: \"slides\" | \"sheets\" | \"docs\" | \"data\" | \"whiteboard\" | \"design\" | \"motion\" | \"page\", title: \"...\", files: { ... } })` 一步创建产物并获取 `url` / `root`；",
  "2. 如需修改已有产物目录内的多个文件，可使用路径监禁工具 `oa_list_files`、`oa_read_file`、`oa_write_file`（仅允许访问产物 `<root>` 目录内文件，写完后编辑器会自动热刷新）；",
  "3. 结合当前 Medical Spatial 检查中的真实分割体积（mL）、测距（mm）、层数与影像分析结论填充专业临床内容；严禁捏造未验证数值。",
].join("\n")

const SLASH_COMMANDS = [
  { cmd: "/artifact slides ", desc: "用 Open Artifacts 创建 16:9 病例汇报演示文稿 (PPTX/PDF)" },
  { cmd: "/artifact sheets ", desc: "用 Open Artifacts 创建影像定量统计电子表格 (XLSX/CSV)" },
  { cmd: "/artifact docs ", desc: "用 Open Artifacts 编写协同阅片报告与术前方案文档 (DOCX/PDF)" },
  { cmd: "/artifact data ", desc: "用 Open Artifacts 搭建病例指标与模型对比数据看板" },
  { cmd: "/context", desc: "打开双栏上下文检查器（8类构成 / 时间线 / 明细浏览器）" },
  { cmd: "/segment", desc: "打开本地 AI 自动分割配置面板" },
  { cmd: "/settings", desc: "打开设置中心配置本地 Codex / Claude / Pi、BYOK 或 Open Artifacts" },
  { cmd: "/compact", desc: "压缩早期对话为结构化摘要，释放上下文窗口" },
  { cmd: "/side", desc: "打开独立侧边追问抽屉（不污染主会话）" },
  { cmd: "/case", desc: "跳转到案例目录与 uv 脚本运行面板" },
  { cmd: "/reset", desc: "清空当前会话上下文并记录重置事件" },
] as const

function loadPersistedWidth(): number {
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= MIN_SIDEBAR_WIDTH && parsed <= MAX_SIDEBAR_WIDTH) {
      return parsed
    }
  } catch {
    // ignore
  }
  return DEFAULT_SIDEBAR_WIDTH
}

function buildContextSnapshot(args: {
  readonly id: string
  readonly seq: number
  readonly model: string
  readonly contextWindow?: number
  readonly purpose: "TURN" | "COMPACTION"
  readonly durationMs: number
  readonly viewContext: StudioPlatformViewContext
  readonly compactedSummary: string | null
  readonly turns: readonly AgentChatTurn[]
  readonly latestSteps?: readonly WorkProcessStep[]
  readonly latestThinking?: string
  readonly latestReply?: string
  readonly humanDeltaSummary?: string | null
  readonly uiSdkAgent?: StudioUiSdkAgentController
  readonly providerUsage?: {
    readonly promptTokens: number
    readonly completionTokens: number
    readonly cacheReadTokens?: number
  } | null
}): StudioModelCallRecord {
  const includedItems: StudioContextItem[] = []
  const responseItems: StudioContextItem[] = []

  includedItems.push({
    id: `${args.id}-sys`,
    kind: "INSTRUCTIONS",
    label: "medical-spatial-platform-system.md",
    source: "BUILTIN",
    content: SYSTEM_PROMPT_TEXT,
    tokens: estimateTextTokens(SYSTEM_PROMPT_TEXT),
  })

  const uiAgent = args.uiSdkAgent ?? getStudioUiSdkAgent()
  const uiSdkControls = uiAgent
    .snapshot({ includeOffPage: false })
    .filter((c) => c.component !== "more" && c.component !== "closed")
  const spatialPayload = JSON.stringify(
    {
      workspace: {
        id: args.viewContext.workspaceId,
        name: args.viewContext.workspaceName,
        theme: args.viewContext.theme,
        activeView: args.viewContext.activeView,
        activeProjectId: args.viewContext.activeProjectId,
        projectCount: args.viewContext.projects.length,
        studyCount: args.viewContext.studies.length,
      },
      activeStudy: args.viewContext.study,
      visibleUiControls: uiSdkControls.slice(0, 24).map((c) => ({
        ref: c.ref,
        component: c.component,
        ...(c.label ? { label: c.label } : {}),
        ...(c.confirm ? { confirm: c.confirm } : {}),
        actions: c.actions,
      })),
    },
    null,
    2,
  )
  includedItems.push({
    id: `${args.id}-spatial`,
    kind: "SPATIAL_CONTEXT",
    label: args.viewContext.study
      ? `PlatformViewContext (${args.viewContext.study.name} · Z=${args.viewContext.study.sliceIndex + 1})`
      : `PlatformViewContext (${args.viewContext.activeView})`,
    source: "UI_BRIDGE",
    content: args.humanDeltaSummary
      ? `${spatialPayload}\n\n${args.humanDeltaSummary}`
      : spatialPayload,
    tokens: estimateTextTokens(
      args.humanDeltaSummary
        ? `${spatialPayload}\n\n${args.humanDeltaSummary}`
        : spatialPayload,
    ),
  })

  for (const tool of STUDIO_PLATFORM_TOOL_DEFINITIONS) {
    const schemaText = JSON.stringify(
      {
        name: tool.name,
        domain: tool.domain,
        requiresApproval: tool.requiresApproval,
        description: tool.description,
        parameters: tool.parameters,
      },
      null,
      2,
    )
    includedItems.push({
      id: `${args.id}-tool-${tool.name}`,
      kind: "TOOL_DEFINITION",
      label: tool.name,
      source: tool.domain === "ui-bridge" ? "UI_BRIDGE" : "CORE",
      content: schemaText,
      tokens: estimateTextTokens(schemaText),
    })
  }
  for (const sdkTool of uiAgent.tools) {
    const toolName = `ui_${sdkTool.name}`
    const schemaText = JSON.stringify(
      {
        name: toolName,
        domain: "ui-bridge",
        requiresApproval: false,
        description: sdkTool.description,
        parameters: sdkTool.inputSchema,
      },
      null,
      2,
    )
    includedItems.push({
      id: `${args.id}-tool-${toolName}`,
      kind: "TOOL_DEFINITION",
      label: toolName,
      source: "UI_BRIDGE",
      content: schemaText,
      tokens: estimateTextTokens(schemaText),
    })
  }

  // 4. Compacted Summary (if any)
  if (args.compactedSummary) {
    includedItems.push({
      id: `${args.id}-compact`,
      kind: "COMPACTED_SUMMARY",
      label: "历史对话压缩摘要",
      source: "BUILTIN",
      content: args.compactedSummary,
      tokens: estimateTextTokens(args.compactedSummary),
    })
  }

  // 5. Historical Conversation Turns & Prior Tool Executions
  for (const turn of args.turns) {
    if (turn.role === "user") {
      const imageCount = turn.images?.length ?? 0
      includedItems.push({
        id: `${args.id}-u-${turn.id}`,
        kind: "USER_MESSAGE",
        label: `用户 (${turn.timestamp})${imageCount > 0 ? ` · ${imageCount} 图` : ""}`,
        content:
          imageCount > 0
            ? `${turn.text}\n[附带 ${imageCount} 张多模态图像: ${(turn.images ?? []).map((im) => im.label ?? "image").join(", ")}]`
            : turn.text,
        tokens: estimateTextTokens(turn.text) + imageCount * 768,
      })
    } else {
      if (turn.thinkingText) {
        includedItems.push({
          id: `${args.id}-th-${turn.id}`,
          kind: "REASONING",
          label: `思考链 (${turn.timestamp})`,
          content: turn.thinkingText,
          tokens: estimateTextTokens(turn.thinkingText),
        })
      }
      for (const st of turn.workSteps ?? []) {
        includedItems.push({
          id: `${args.id}-tc-${st.id}`,
          kind: "TOOL_CALL",
          label: st.tool,
          source: st.domain === "ui-bridge" ? "UI_BRIDGE" : "CORE",
          content: `${st.tool}()`,
          tokens: estimateTextTokens(st.tool) + 12,
        })
        includedItems.push({
          id: `${args.id}-tr-${st.id}`,
          kind: "TOOL_RESULT",
          label: `${st.tool} → ${st.ok ? "OK" : "ERR"}`,
          source: st.domain === "ui-bridge" ? "UI_BRIDGE" : "CORE",
          content: JSON.stringify({ ok: st.ok, summary: st.summary, durationMs: st.durationMs }, null, 2),
          tokens: estimateTextTokens(st.summary) + 18,
        })
      }
      includedItems.push({
        id: `${args.id}-a-${turn.id}`,
        kind: "ASSISTANT_MESSAGE",
        label: `助手 (${turn.timestamp})`,
        content: turn.text,
        tokens: estimateTextTokens(turn.text),
      })
    }
  }

  // 6. Current Call Response Items
  if (args.latestThinking) {
    responseItems.push({
      id: `${args.id}-resp-think`,
      kind: "REASONING",
      label: "本次推理与规划",
      content: args.latestThinking,
      tokens: estimateTextTokens(args.latestThinking),
    })
  }
  for (const st of args.latestSteps ?? []) {
    responseItems.push({
      id: `${args.id}-resp-tc-${st.id}`,
      kind: "TOOL_CALL",
      label: st.tool,
      source: st.domain === "ui-bridge" ? "UI_BRIDGE" : "CORE",
      content: `${st.tool}()`,
      tokens: estimateTextTokens(st.tool) + 12,
    })
    responseItems.push({
      id: `${args.id}-resp-tr-${st.id}`,
      kind: "TOOL_RESULT",
      label: `${st.tool} 回执`,
      source: st.domain === "ui-bridge" ? "UI_BRIDGE" : "CORE",
      content: JSON.stringify({ ok: st.ok, summary: st.summary, durationMs: st.durationMs }, null, 2),
      tokens: estimateTextTokens(st.summary) + 18,
    })
  }
  if (args.latestReply) {
    responseItems.push({
      id: `${args.id}-resp-msg`,
      kind: "ASSISTANT_MESSAGE",
      label: "最终回复",
      source: args.providerUsage ? "LLM" : "BUILTIN",
      content: args.latestReply,
      tokens: estimateTextTokens(args.latestReply),
    })
  }

  const byKind: Record<ContextItemKind, number> = {
    INSTRUCTIONS: 0,
    SPATIAL_CONTEXT: 0,
    TOOL_DEFINITION: 0,
    COMPACTED_SUMMARY: 0,
    USER_MESSAGE: 0,
    ASSISTANT_MESSAGE: 0,
    REASONING: 0,
    TOOL_CALL: 0,
    TOOL_RESULT: 0,
  }
  for (const item of includedItems) {
    byKind[item.kind] += item.tokens
  }
  const estimatedPromptTokens = Object.values(byKind).reduce((a, b) => a + b, 0)
  const estimatedCompletionTokens = responseItems.reduce((a, b) => a + b.tokens, 0)

  return {
    id: args.id,
    seq: args.seq,
    startedAt: new Date().toISOString(),
    durationMs: args.durationMs,
    model: args.model,
    purpose: args.purpose,
    contextWindow: args.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    usage: args.providerUsage
      ? {
          promptTokens: args.providerUsage.promptTokens,
          completionTokens: args.providerUsage.completionTokens,
          cacheReadTokens: args.providerUsage.cacheReadTokens ?? 0,
          source: "provider",
        }
      : {
          promptTokens: estimatedPromptTokens,
          completionTokens: estimatedCompletionTokens,
          cacheReadTokens: 0,
          source: "estimated",
        },
    byKind,
    includedItems,
    responseItems,
  }
}

/** Map an LLM tool_call (name + args) to one or more strongly-typed StudioAgentUiCommands */
function translateToolCallToCommands(
  name: string,
  args: Record<string, unknown>,
  viewContext: StudioPlatformViewContext,
): { readonly cmds: readonly StudioAgentUiCommand[]; readonly requiresApproval?: boolean; readonly approvalTitle?: string } {
  switch (name) {
    case "ui_navigate_view":
      if (typeof args.view === "string") {
        return { cmds: [{ type: "navigate-view", view: args.view as never }] }
      }
      return { cmds: [] }
    case "ui_open_study":
      return {
        cmds: [
          {
            type: "open-study",
            query: typeof args.query === "string" ? args.query : "",
          },
        ],
      }
    case "ui_set_theme":
      return {
        cmds: [
          {
            type: "set-theme",
            theme:
              args.theme === "dark" || args.theme === "light" || args.theme === "toggle"
                ? args.theme
                : "toggle",
          },
        ],
      }
    case "ui_open_dialog":
      if (typeof args.dialog === "string") {
        return { cmds: [{ type: "open-dialog", dialog: args.dialog as never }] }
      }
      return { cmds: [] }
    case "ui_set_hanging_layout":
      if (typeof args.layout === "string") {
        return { cmds: [{ type: "set-hanging-layout", layout: args.layout as StudyHangingLayout }] }
      }
      return { cmds: [] }
    case "ui_set_window_level":
      if (typeof args.width === "number" && typeof args.level === "number") {
        return { cmds: [{ type: "set-window-level", width: args.width, level: args.level }] }
      }
      return { cmds: [] }
    case "ui_set_slice":
      if (typeof args.sliceIndex === "number") {
        return {
          cmds: [
            {
              type: "set-slice",
              sliceIndex: Math.max(0, Math.round(args.sliceIndex)),
              plane:
                args.plane === "axial" || args.plane === "coronal" || args.plane === "sagittal"
                  ? args.plane
                  : undefined,
            },
          ],
        }
      }
      return { cmds: [] }
    case "ui_set_overlay_mode":
      return {
        cmds: [
          {
            type: "set-overlay-mode",
            showOverlay: args.showOverlay !== false,
            mode:
              args.mode === "contour" || args.mode === "fill" || args.mode === "both"
                ? args.mode
                : undefined,
          },
        ],
      }
    case "ui_select_segmentation":
      if (typeof args.segmentationId === "string" && args.segmentationId.trim()) {
        return {
          cmds: [{ type: "select-segmentation", segmentationId: args.segmentationId.trim() }],
        }
      }
      return { cmds: [] }
    case "ui_focus_segment":
      if (typeof args.segmentId === "string") {
        return {
          cmds: [
            {
              type: "focus-segment",
              segmentId: args.segmentId,
              enterFocus: args.enterFocus === true,
            },
          ],
        }
      }
      return { cmds: [] }
    case "ui_set_segment_visibility": {
      if (typeof args.segmentId !== "string") return { cmds: [] }
      const cmds: StudioAgentUiCommand[] = []
      if (typeof args.visible === "boolean") {
        cmds.push({
          type: "set-segment-visibility",
          segmentId: args.segmentId,
          visible: args.visible,
        })
      }
      if (typeof args.opacity === "number") {
        cmds.push({
          type: "set-segment-opacity",
          segmentId: args.segmentId,
          opacity: args.opacity,
        })
      }
      if (cmds.length === 0) {
        cmds.push({
          type: "set-segment-visibility",
          segmentId: args.segmentId,
          visible: true,
        })
      }
      return { cmds }
    }
    case "ui_set_3d_appearance": {
      const cmds: StudioAgentUiCommand[] = []
      if (typeof args.style === "string") {
        cmds.push({
          type: "set-3d-style",
          style: args.style as SurfaceRenderStyle,
          shellOpacityPct:
            typeof args.shellOpacityPct === "number" ? args.shellOpacityPct : undefined,
        })
      }
      if (typeof args.cameraPreset === "string") {
        cmds.push({ type: "set-3d-camera", preset: args.cameraPreset as Camera3DPresetId })
      }
      return { cmds }
    }
    case "ui_set_panel":
      return {
        cmds: [
          {
            type: "set-inspector",
            open: args.open !== false,
            tab:
              args.tab === "layers" ||
              args.tab === "analysis" ||
              args.tab === "review" ||
              args.tab === "drafts"
                ? (args.tab as StudyInspectorTabId)
                : args.side === "left"
                  ? "layers"
                  : undefined,
          },
        ],
      }
    case "ui_set_tool": {
      const cmds: StudioAgentUiCommand[] = []
      if (typeof args.tool === "string") {
        cmds.push({ type: "set-active-tool", tool: args.tool as never })
      }
      if (typeof args.brushRadiusMm === "number") {
        cmds.push({ type: "set-brush-radius", radiusMm: args.brushRadiusMm })
      }
      if (typeof args.zoom === "number") {
        cmds.push({ type: "set-zoom", zoom: args.zoom })
      }
      return { cmds }
    }
    case "ui_click_control":
      return {
        cmds: [
          {
            type: "click-ui-control",
            ref: typeof args.ref === "string" ? args.ref : undefined,
            testId: typeof args.testId === "string" ? args.testId : undefined,
            labelQuery: typeof args.labelQuery === "string" ? args.labelQuery : undefined,
          },
        ],
      }
    case "core_measure_volume":
      return { cmds: [{ type: "trigger-compute-volume" }] }
    case "core_save_scene_or_landmark":
      return {
        cmds: [
          args.kind === "landmark"
            ? { type: "trigger-save-landmark", label: typeof args.name === "string" ? args.name : undefined }
            : { type: "trigger-save-scene", name: typeof args.name === "string" ? args.name : undefined },
        ],
      }
    case "core_reconstruct_3d":
      return {
        cmds: [{ type: "trigger-reconstruct-3d" }],
        requiresApproval: true,
        approvalTitle: `重建正式 3D VTK 表面 · ${viewContext.study?.selectedSegmentLabel ?? "当前对象"}`,
      }
    case "core_create_draft":
      return {
        cmds: [{ type: "trigger-create-draft" }],
        requiresApproval: true,
        approvalTitle: "在当前项目新建独立编辑草稿",
      }
    default:
      return { cmds: [] }
  }
}

/** Deterministic multi-intent local planner supporting compound Chinese/English UI + Core requests */
function planLocalPlatformActions(
  prompt: string,
  viewContext: StudioPlatformViewContext,
): {
  readonly commands: Array<{ readonly tool: string; readonly domain: WorkProcessStep["domain"]; readonly cmd: StudioAgentUiCommand }>
  readonly approval?: AgentApprovalPayload
  readonly summaryHint?: string
} {
  const lower = prompt.toLowerCase()
  const commands: Array<{ readonly tool: string; readonly domain: WorkProcessStep["domain"]; readonly cmd: StudioAgentUiCommand }> = []
  let approval: AgentApprovalPayload | undefined
  const st = viewContext.study

  // 1. Theme control
  if (lower.includes("深色") || lower.includes("暗黑") || lower.includes("dark")) {
    commands.push({ tool: "ui_set_theme('dark')", domain: "ui-bridge", cmd: { type: "set-theme", theme: "dark" } })
  } else if (lower.includes("浅色") || lower.includes("亮色") || lower.includes("light")) {
    commands.push({ tool: "ui_set_theme('light')", domain: "ui-bridge", cmd: { type: "set-theme", theme: "light" } })
  }

  // 2. Top-level View Navigation & Dialogs
  if (lower.includes("设置") || lower.includes("provider") || lower.includes("服务商")) {
    commands.push({ tool: "ui_navigate_view('settings')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "settings" } })
  } else if (lower.includes("案例") || lower.includes("uv") || lower.includes("脚本")) {
    commands.push({ tool: "ui_navigate_view('cases')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "cases" } })
  } else if (lower.includes("审核队列")) {
    commands.push({ tool: "ui_navigate_view('reviews')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "reviews" } })
  } else if (lower.includes("研究记录") || lower.includes("历史记录")) {
    commands.push({ tool: "ui_navigate_view('history')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "history" } })
  } else if (lower.includes("影像库")) {
    commands.push({ tool: "ui_navigate_view('library')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "library" } })
  } else if (lower.includes("研究项目") || lower.includes("项目列表")) {
    commands.push({ tool: "ui_navigate_view('projects')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "projects" } })
  } else if (lower.includes("工作台首页") || lower.includes("返回工作台")) {
    commands.push({ tool: "ui_navigate_view('workbench')", domain: "ui-bridge", cmd: { type: "navigate-view", view: "workbench" } })
  }

  if (lower.includes("搜索") || lower.includes("search")) {
    commands.push({ tool: "ui_open_dialog('search')", domain: "ui-bridge", cmd: { type: "open-dialog", dialog: "search" } })
  } else if (lower.includes("新建项目")) {
    commands.push({ tool: "ui_open_dialog('create-project')", domain: "ui-bridge", cmd: { type: "open-dialog", dialog: "create-project" } })
  } else if (lower.includes("导入影像") || lower.includes("上传 ct") || lower.includes("导入 seg")) {
    commands.push({ tool: "ui_open_dialog('import')", domain: "ui-bridge", cmd: { type: "open-dialog", dialog: "import" } })
  } else if (lower.includes("连接设置") || lower.includes("core 连接")) {
    commands.push({ tool: "ui_open_dialog('connection')", domain: "ui-bridge", cmd: { type: "open-dialog", dialog: "connection" } })
  }

  // Open a specific study if requested
  if (
    (lower.includes("打开") || lower.includes("切换")) &&
    (lower.includes("crlm") || lower.includes("lung") || lower.includes("肝") || lower.includes("肺") || lower.includes("病例") || lower.includes("检查")) &&
    !st
  ) {
    const query = lower.includes("crlm") || lower.includes("肝")
      ? "liver"
      : lower.includes("lung") || lower.includes("肺")
        ? "lung"
        : ""
    commands.push({ tool: `ui_open_study('${query || "first"}')`, domain: "ui-bridge", cmd: { type: "open-study", query } })
  }

  // 3. Study-specific controls (compound commands supported!)
  if (st) {
    // Hanging Layout
    if (lower.includes("1+2") || lower.includes("轴位主")) {
      commands.push({ tool: "ui_set_hanging_layout('1+2')", domain: "ui-bridge", cmd: { type: "set-hanging-layout", layout: "1+2" } })
    } else if (lower.includes("2×2") || lower.includes("2x2")) {
      commands.push({ tool: "ui_set_hanging_layout('2x2')", domain: "ui-bridge", cmd: { type: "set-hanging-layout", layout: "2x2" } })
    } else if (lower.includes("单层") || lower.includes("精修")) {
      commands.push({ tool: "ui_set_hanging_layout('refine')", domain: "ui-bridge", cmd: { type: "set-hanging-layout", layout: "refine" } })
    } else if (lower.includes("全屏 3d") || lower.includes("全屏3d") || lower.includes("三维全景")) {
      commands.push({ tool: "ui_set_hanging_layout('3d-full')", domain: "ui-bridge", cmd: { type: "set-hanging-layout", layout: "3d-full" } })
    }

    // Window/Level presets
    if (lower.includes("肺窗")) {
      commands.push({ tool: "ui_set_window_level(1500, -600)", domain: "ui-bridge", cmd: { type: "set-window-level", width: 1500, level: -600 } })
    } else if (lower.includes("肝脏精细") || lower.includes("肝窗")) {
      commands.push({ tool: "ui_set_window_level(180, 55)", domain: "ui-bridge", cmd: { type: "set-window-level", width: 180, level: 55 } })
    } else if (lower.includes("骨窗")) {
      commands.push({ tool: "ui_set_window_level(1800, 400)", domain: "ui-bridge", cmd: { type: "set-window-level", width: 1800, level: 400 } })
    } else if (lower.includes("腹部") || lower.includes("软组织")) {
      commands.push({ tool: "ui_set_window_level(400, 40)", domain: "ui-bridge", cmd: { type: "set-window-level", width: 400, level: 40 } })
    }

    // Overlay Mode
    if (lower.includes("纯轮廓") || lower.includes("仅轮廓")) {
      commands.push({ tool: "ui_set_overlay_mode(true, 'contour')", domain: "ui-bridge", cmd: { type: "set-overlay-mode", showOverlay: true, mode: "contour" } })
    } else if (lower.includes("关闭叠加") || lower.includes("隐藏叠加") || lower.includes("纯灰阶")) {
      commands.push({ tool: "ui_set_overlay_mode(false)", domain: "ui-bridge", cmd: { type: "set-overlay-mode", showOverlay: false } })
    } else if (lower.includes("色块填充") || lower.includes("半透明填充")) {
      commands.push({ tool: "ui_set_overlay_mode(true, 'fill')", domain: "ui-bridge", cmd: { type: "set-overlay-mode", showOverlay: true, mode: "fill" } })
    }

    // Slice jump ("第 45 层" / "z=45")
    const sliceMatch = prompt.match(/(?:第\s*(\d+)\s*层|z\s*=?\s*(\d+)|slice\s*(\d+))/i)
    if (sliceMatch) {
      const target1Based = Number(sliceMatch[1] ?? sliceMatch[2] ?? sliceMatch[3])
      if (Number.isFinite(target1Based) && target1Based >= 1) {
        const idx = Math.max(0, Math.min(st.sliceCount - 1, target1Based - 1))
        commands.push({ tool: `ui_set_slice(${idx})`, domain: "ui-bridge", cmd: { type: "set-slice", sliceIndex: idx } })
      }
    }

    // Zoom ("缩放 200%" / "放大到 2")
    const zoomMatch = prompt.match(/(?:缩放|放大到?|zoom)\s*(\d+(?:\.\d+)?)\s*(%?)/i)
    if (zoomMatch) {
      const num = Number(zoomMatch[1])
      const factor = zoomMatch[2] === "%" || num > 10 ? num / 100 : num
      if (Number.isFinite(factor) && factor > 0) {
        commands.push({ tool: `ui_set_zoom(${factor.toFixed(2)})`, domain: "ui-bridge", cmd: { type: "set-zoom", zoom: factor } })
      }
    }
    if (lower.includes("重置视图")) {
      commands.push({ tool: "ui_reset_view()", domain: "ui-bridge", cmd: { type: "reset-view" } })
    }

    // 3D Styles & Camera
    if (lower.includes("冰川")) {
      commands.push({ tool: "ui_set_3d_appearance('glacier')", domain: "ui-bridge", cmd: { type: "set-3d-style", style: "glacier" } })
    } else if (lower.includes("象牙")) {
      commands.push({ tool: "ui_set_3d_appearance('ivory')", domain: "ui-bridge", cmd: { type: "set-3d-style", style: "ivory" } })
    } else if (lower.includes("线框")) {
      commands.push({ tool: "ui_set_3d_appearance('wireframe')", domain: "ui-bridge", cmd: { type: "set-3d-style", style: "wireframe" } })
    }
    if (lower.includes("顶视")) {
      commands.push({ tool: "ui_set_3d_camera('superior')", domain: "ui-bridge", cmd: { type: "set-3d-camera", preset: "superior" } })
    } else if (lower.includes("侧位")) {
      commands.push({ tool: "ui_set_3d_camera('lateral')", domain: "ui-bridge", cmd: { type: "set-3d-camera", preset: "lateral" } })
    } else if (lower.includes("后位")) {
      commands.push({ tool: "ui_set_3d_camera('posterior')", domain: "ui-bridge", cmd: { type: "set-3d-camera", preset: "posterior" } })
    }

    // Segment Focus / Visibility
    const matchedSeg =
      st.segments.find(
        (s) =>
          lower.includes(s.label.toLowerCase()) ||
          lower.includes(s.segmentId.toLowerCase()) ||
          lower.includes(`#${s.segmentNumber}`),
      ) ??
      (lower.includes("病灶") || lower.includes("肿瘤") || lower.includes("最小")
        ? [...st.segments].filter((s) => s.volumeMl > 0).sort((a, b) => a.volumeMl - b.volumeMl)[0]
        : undefined)

    if (matchedSeg && (lower.includes("隐藏") || lower.includes("关闭图层"))) {
      commands.push({
        tool: `ui_set_segment_visibility('${matchedSeg.segmentId}', false)`,
        domain: "ui-bridge",
        cmd: { type: "set-segment-visibility", segmentId: matchedSeg.segmentId, visible: false },
      })
    } else if (matchedSeg && (lower.includes("显示") && !lower.includes("叠加"))) {
      commands.push({
        tool: `ui_set_segment_visibility('${matchedSeg.segmentId}', true)`,
        domain: "ui-bridge",
        cmd: { type: "set-segment-visibility", segmentId: matchedSeg.segmentId, visible: true },
      })
    } else if (matchedSeg && (lower.includes("定位") || lower.includes("放大") || lower.includes("精查") || lower.includes("聚焦"))) {
      commands.push({
        tool: `ui_focus_segment('${matchedSeg.segmentId}', enterFocus=true)`,
        domain: "ui-bridge",
        cmd: { type: "focus-segment", segmentId: matchedSeg.segmentId, enterFocus: lower.includes("放大") || lower.includes("精查") },
      })
    }

    // Panels & Tools
    if (lower.includes("展开左") || lower.includes("结构栏")) {
      commands.push({ tool: "ui_set_panel('left', true)", domain: "ui-bridge", cmd: { type: "set-left-browser", open: true } })
    } else if (lower.includes("收起左")) {
      commands.push({ tool: "ui_set_panel('left', false)", domain: "ui-bridge", cmd: { type: "set-left-browser", open: false } })
    }
    if (lower.includes("定量面板") || lower.includes("几何面板")) {
      commands.push({ tool: "ui_set_panel('right', true, 'analysis')", domain: "ui-bridge", cmd: { type: "set-inspector", open: true, tab: "analysis" } })
    } else if (lower.includes("评论面板") || lower.includes("审核面板")) {
      commands.push({ tool: "ui_set_panel('right', true, 'review')", domain: "ui-bridge", cmd: { type: "set-inspector", open: true, tab: "review" } })
    } else if (lower.includes("图层面板")) {
      commands.push({ tool: "ui_set_panel('right', true, 'layers')", domain: "ui-bridge", cmd: { type: "set-inspector", open: true, tab: "layers" } })
    } else if (lower.includes("草稿面板") || lower.includes("场景面板")) {
      commands.push({ tool: "ui_set_panel('right', true, 'drafts')", domain: "ui-bridge", cmd: { type: "set-inspector", open: true, tab: "drafts" } })
    }

    if (lower.includes("画笔")) {
      commands.push({ tool: "ui_set_tool('brush')", domain: "ui-bridge", cmd: { type: "set-active-tool", tool: "brush" } })
      const radMatch = prompt.match(/(\d+(?:\.\d+)?)\s*mm/i)
      if (radMatch) {
        commands.push({
          tool: `ui_set_brush_radius(${radMatch[1]})`,
          domain: "ui-bridge",
          cmd: { type: "set-brush-radius", radiusMm: Number(radMatch[1]) },
        })
      }
    } else if (lower.includes("擦除")) {
      commands.push({ tool: "ui_set_tool('erase')", domain: "ui-bridge", cmd: { type: "set-active-tool", tool: "erase" } })
    } else if (lower.includes("十字") || lower.includes("定位工具")) {
      commands.push({ tool: "ui_set_tool('crosshair')", domain: "ui-bridge", cmd: { type: "set-active-tool", tool: "crosshair" } })
    }

    // Safe Core Reads / Annotations
    if (lower.includes("计算体积") || lower.includes("算体积") || lower.includes("掩膜体积")) {
      commands.push({ tool: "core_measure_volume()", domain: "core-read", cmd: { type: "trigger-compute-volume" } })
    }
    if (lower.includes("保存场景")) {
      commands.push({ tool: "core_save_scene()", domain: "core-read", cmd: { type: "trigger-save-scene" } })
    }
    if (lower.includes("保存标志点") || lower.includes("标志点")) {
      commands.push({ tool: "core_save_landmark()", domain: "core-read", cmd: { type: "trigger-save-landmark" } })
    }

    // Approval-Gated Core Compute / Revisions
    if (lower.includes("重建") && (lower.includes("3d") || lower.includes("表面") || lower.includes("网格"))) {
      approval = {
        id: `apr-rec-${Date.now()}`,
        title: `重建正式 3D VTK 表面 · ${st.selectedSegmentLabel ?? "当前对象"}`,
        commandSummary: `core.spatial.reconstruct(source=${st.segmentationRefLabel ?? "active"})`,
        reason: "将调用受管 Python VTK Worker 执行 Flying Edges 重建，仅产出只读网格，不修改医学分割基线。",
        status: "pending",
        onApproveCommand: { type: "trigger-reconstruct-3d" },
      }
    } else if (lower.includes("新建草稿") || lower.includes("创建草稿")) {
      approval = {
        id: `apr-draft-${Date.now()}`,
        title: "在当前项目新建独立编辑草稿",
        commandSummary: `core.draft.create(base=${st.segmentationRefLabel ?? "active"})`,
        reason: "将在当前项目作用域创建独立草稿分支，供人工精修或受控提交。",
        status: "pending",
        onApproveCommand: { type: "trigger-create-draft" },
      }
    }
  }

  // 4. Generic UI Click ("点击 xxx")
  const clickMatch = prompt.match(/(?:点击|按下|触发)\s*[「“"]?([^」”"\s，。,。]{2,18})[」”"]?/)
  if (commands.length === 0 && clickMatch?.[1]) {
    commands.push({
      tool: `ui_click_control('${clickMatch[1]}')`,
      domain: "ui-bridge",
      cmd: { type: "click-ui-control", labelQuery: clickMatch[1] },
    })
  }

  return { commands, approval }
}

export interface StudioAgentExternalPrompt {
  readonly nonce: number
  readonly text: string
  readonly attachSlice?: boolean
}

export interface StudioClinMeshAgentSidebarProps {
  readonly open: boolean
  readonly viewContext: StudioPlatformViewContext
  readonly connection?: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly uiSdkAgent?: StudioUiSdkAgentController
  readonly egressPolicy?: EgressAuthorizationPolicy
  readonly modelPixelAccessAuthorized?: boolean
  readonly onRuntimeEvent?: (event: AgentSessionEvent) => void
  readonly externalPrompt?: StudioAgentExternalPrompt | null
  readonly externalSessionSelect?: { readonly sessionId: string; readonly nonce: number } | null
  readonly activeOpenArtifactId?: string | null
  readonly onOpenArtifact?: (
    target: OpenArtifactCardTarget,
    embedOrigins: readonly string[],
  ) => void
  readonly onOpenSettings?: (section?: StudioSettingsSectionId) => void
  readonly onOpenLocalAiSegSheet?: () => void
  readonly onStudyMutated?: () => Promise<void> | void
  readonly onCollapse: () => void
  readonly onExpand: () => void
  readonly onDispatchCommand: (cmd: StudioAgentUiCommand) => StudioUiCommandExecutionResult
  readonly onCaptureViewport: () => string | null
  readonly onInspectSlice?: (params: {
    readonly plane?: "axial" | "coronal" | "sagittal"
    readonly sliceIndex?: number
    readonly windowPreset?: "abdomen" | "liver" | "lung" | "bone" | "current"
    readonly windowWidth?: number
    readonly windowLevel?: number
    readonly showOverlay?: boolean
  }) => Promise<InspectedSliceResult | null>
  readonly onInspectMultiSlice?: (params: {
    readonly plane?: "axial" | "coronal" | "sagittal"
    readonly sliceIndices: readonly number[]
    readonly windowPreset?: "abdomen" | "liver" | "lung" | "bone" | "current"
    readonly windowWidth?: number
    readonly windowLevel?: number
    readonly showOverlay?: boolean
  }) => Promise<readonly InspectedSliceResult[]>
  readonly onRunningStateChange?: (running: boolean) => void
  readonly onPresenceChange?: (presence: StudioAgentPresenceState) => void
  readonly stopRef?: React.MutableRefObject<(() => void) | null>
}

export function StudioClinMeshAgentSidebar({
  open,
  viewContext,
  connection,
  fetchImpl,
  uiSdkAgent,
  egressPolicy,
  modelPixelAccessAuthorized,
  onRuntimeEvent,
  externalPrompt,
  externalSessionSelect,
  activeOpenArtifactId = null,
  onOpenArtifact,
  onOpenSettings,
  onOpenLocalAiSegSheet,
  onStudyMutated,
  onCollapse,
  onExpand,
  onDispatchCommand,
  onCaptureViewport,
  onInspectSlice,
  onInspectMultiSlice,
  onRunningStateChange,
  onPresenceChange,
  stopRef,
}: StudioClinMeshAgentSidebarProps) {
  const scopeKey = buildScopeKey(viewContext)
  const viewContextRef = React.useRef(viewContext)
  viewContextRef.current = viewContext
  const activeUiSdkAgent = React.useMemo(
    () => uiSdkAgent ?? getStudioUiSdkAgent(),
    [uiSdkAgent],
  )
  const runtimeStorageBySessionRef = React.useRef<
    Map<string, StudioAgentSessionStorage>
  >(new Map())
  const runtimeSessionIdByUiSessionRef = React.useRef<Map<string, string>>(
    new Map(),
  )
  const [activeRuntimeSessionId, setActiveRuntimeSessionId] = React.useState<
    string | null
  >(null)
  const [pendingUiConfirm, setPendingUiConfirm] = React.useState<{
    readonly step: AgentAction
    readonly resolve: (approved: boolean) => void
  } | null>(null)
  const pendingUiConfirmRef = React.useRef<{
    readonly step: AgentAction
    readonly resolve: (approved: boolean) => void
  } | null>(null)
  pendingUiConfirmRef.current = pendingUiConfirm

  React.useEffect(() => {
    const handler = (
      step: AgentAction,
      context: { readonly signal: AbortSignal },
    ): Promise<boolean> => {
      if (context.signal.aborted) return Promise.resolve(false)
      return new Promise<boolean>((resolve) => {
        let settled = false
        const settle = (approved: boolean) => {
          if (settled) return
          settled = true
          context.signal.removeEventListener("abort", onAbort)
          setPendingUiConfirm((cur) => (cur?.resolve === settle ? null : cur))
          resolve(approved)
        }
        const onAbort = () => settle(false)
        context.signal.addEventListener("abort", onAbort, { once: true })
        setPendingUiConfirm({ step, resolve: settle })
      })
    }
    activeUiSdkAgent.setConfirmationHandler(handler)
    return () => {
      pendingUiConfirmRef.current?.resolve(false)
      activeUiSdkAgent.setConfirmationHandler(null)
    }
  }, [activeUiSdkAgent])
  const localModelDisplayNamesRef = React.useRef<Record<string, string>>({})
  const studioSettings = useStudioSettings()
  const studioBranding = useStudioBranding()
  const agentSettings = studioSettings.agent

  const [sidebarWidth, setSidebarWidth] = React.useState<number>(() => loadPersistedWidth())
  const [wideMode, setWideMode] = React.useState(false)
  const [localProviders, setLocalProviders] = React.useState<readonly LlmLocalProviderSummary[]>([])
  const localProvidersRef = React.useRef<readonly LlmLocalProviderSummary[]>([])
  const pendingCatalogPromiseRef = React.useRef<Promise<readonly LlmLocalProviderSummary[]> | null>(null)
  const [catalogRefreshing, setCatalogRefreshing] = React.useState(false)

  const connectionBaseUrl = connection?.baseUrl ?? ""
  const connectionSessionToken = connection?.sessionToken ?? ""
  const connectionToken = connection?.token ?? ""
  const connectionRef = React.useRef(connection)
  connectionRef.current = connection

  const refreshLocalProviders = React.useCallback(
    async (force = false): Promise<readonly LlmLocalProviderSummary[]> => {
      const conn = connectionRef.current
      if (!conn) return localProvidersRef.current
      setCatalogRefreshing(true)
      const promise = (async () => {
        try {
          const cat = await fetchLlmProviderCatalog(conn, { refresh: force, fetchImpl })
          localProvidersRef.current = cat.localProviders
          setLocalProviders(cat.localProviders)
          return cat.localProviders
        } catch {
          return localProvidersRef.current
        } finally {
          setCatalogRefreshing(false)
        }
      })()
      pendingCatalogPromiseRef.current = promise
      try {
        return await promise
      } finally {
        if (pendingCatalogPromiseRef.current === promise) {
          pendingCatalogPromiseRef.current = null
        }
      }
    },
    [connectionBaseUrl, connectionSessionToken, connectionToken, fetchImpl],
  )

  React.useEffect(() => {
    if (!open || !connectionBaseUrl) return
    void refreshLocalProviders(false)
  }, [open, connectionBaseUrl, refreshLocalProviders])

  const activeLocalProvider = React.useMemo(
    () =>
      agentSettings.localProviderId
        ? localProviders.find((p) => p.id === agentSettings.localProviderId) ?? null
        : null,
    [localProviders, agentSettings.localProviderId],
  )

  const activeCatalogModel = React.useMemo(
    () =>
      activeLocalProvider?.models.find((m) => m.id === agentSettings.modelId) ?? null,
    [activeLocalProvider, agentSettings.modelId],
  )

  const updateAgentPrefs = React.useCallback((patch: Partial<StudioAgentSettings>) => {
    updateStudioAgentSettings(patch)
  }, [])

  const [sessionsByScope, setSessionsByScope] = React.useState<
    Record<string, readonly ScopedAgentSession[]>
  >({})
  const [activeSessionByScope, setActiveSessionByScope] = React.useState<
    Record<string, string>
  >({})
  const [allServerSessions, setAllServerSessions] = React.useState<
    readonly StudioAgentSessionSummary[]
  >([])
  const hydratedScopesRef = React.useRef<Set<string>>(new Set())
  const hydratedSessionIdsRef = React.useRef<Set<string>>(new Set())
  const lastExternalSessionNonceRef = React.useRef<number>(0)

  const [openArtifactStatus, setOpenArtifactStatus] =
    React.useState<OpenArtifactStatusResponse | null>(null)
  const openArtifactStatusRef = React.useRef<OpenArtifactStatusResponse | null>(null)
  openArtifactStatusRef.current = openArtifactStatus
  const onOpenArtifactRef = React.useRef(onOpenArtifact)
  onOpenArtifactRef.current = onOpenArtifact

  const [composerText, setComposerText] = React.useState("")
  const [attachedImages, setAttachedImages] = React.useState<readonly AgentChatImageAttachment[]>([])
  const [lightboxImage, setLightboxImage] = React.useState<AgentChatImageAttachment | null>(null)
  const [dragActive, setDragActive] = React.useState(false)
  const [isRunning, setIsRunning] = React.useState(false)
  const [waitingPhase, setWaitingPhase] = React.useState<StudioWaitingPhase>("connecting")
  const [waitingDetail, setWaitingDetail] = React.useState<string | null>(null)
  const [runStartedAtMs, setRunStartedAtMs] = React.useState<number | null>(null)
  const [expandedProcessIds, setExpandedProcessIds] = React.useState<Record<string, boolean>>({})
  const [copiedTurnId, setCopiedTurnId] = React.useState<string | null>(null)
  const [isAtBottom, setIsAtBottom] = React.useState(true)

  const [openMenu, setOpenMenu] = React.useState<
    "none" | "capabilities" | "history" | "artifacts" | "more"
  >("none")
  const [contextOpen, setContextOpen] = React.useState(false)
  const [sideChatOpen, setSideChatOpen] = React.useState(false)
  const [sideChatInput, setSideChatInput] = React.useState("")
  const [sideChatMessages, setSideChatMessages] = React.useState<
    Array<{ role: "user" | "assistant"; text: string }>
  >([
    {
      role: "assistant",
      text: "侧边追问（/side）不会写入主会话上下文，可用于临时确认解剖分段、窗宽标准或空间坐标定义。",
    },
  ])

  const abortRef = React.useRef<AbortController | null>(null)
  const runTokenRef = React.useRef(0)
  const timerRef = React.useRef<number | null>(null)
  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null)
  const scrollEndRef = React.useRef<HTMLDivElement | null>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const lastExternalNonceRef = React.useRef<number>(0)
  const isAtBottomRef = React.useRef(true)

  const scopeTitle = viewContext.study
    ? `${viewContext.study.name} · 空间助手`
    : viewContext.activeProjectName
      ? `${viewContext.activeProjectName} · 助手`
      : "空间研究助手"

  const scopeSessions = React.useMemo<readonly ScopedAgentSession[]>(() => {
    const existing = sessionsByScope[scopeKey]
    if (existing && existing.length > 0) return existing
    return [
      {
        id: `sess-${scopeKey}-1`,
        title: scopeTitle,
        turns: [],
        compactedSummary: null,
        modelCalls: [],
        contextEvents: [],
      },
    ]
  }, [sessionsByScope, scopeKey, scopeTitle])

  const activeSession =
    scopeSessions.find((s) => s.id === activeSessionByScope[scopeKey]) ?? scopeSessions[0]

  const livePreviewCall = React.useMemo<StudioModelCallRecord>(
    () =>
      buildContextSnapshot({
        id: `live-preview-${activeSession.id}`,
        seq: activeSession.modelCalls.length + 1,
        model: agentSettings.modelId,
        purpose: "TURN",
        durationMs: 0,
        viewContext,
        compactedSummary: activeSession.compactedSummary,
        turns: activeSession.turns,
        uiSdkAgent: activeUiSdkAgent,
      }),
    [activeSession, agentSettings.modelId, viewContext, activeUiSdkAgent],
  )

  const latestCall =
    activeSession.modelCalls[activeSession.modelCalls.length - 1] ?? livePreviewCall

  const updateSessionByScopeAndId = React.useCallback(
    (
      targetScopeKey: string,
      targetSessionId: string,
      updater: (session: ScopedAgentSession) => ScopedAgentSession,
    ) => {
      setSessionsByScope((prev) => {
        const list =
          prev[targetScopeKey] && prev[targetScopeKey].length > 0
            ? prev[targetScopeKey]
            : targetScopeKey === scopeKey
              ? scopeSessions
              : []
        if (list.length === 0) return prev
        return {
          ...prev,
          [targetScopeKey]: list.map((s) =>
            s.id === targetSessionId ? updater(s) : s,
          ),
        }
      })
    },
    [scopeKey, scopeSessions],
  )

  const updateActiveSession = React.useCallback(
    (updater: (session: ScopedAgentSession) => ScopedAgentSession) => {
      const targetId = activeSessionByScope[scopeKey] ?? scopeSessions[0].id
      updateSessionByScopeAndId(scopeKey, targetId, updater)
    },
    [scopeKey, scopeSessions, activeSessionByScope, updateSessionByScopeAndId],
  )

  const clearPresence = React.useCallback(() => {
    onPresenceChange?.({
      active: false,
      phase: "idle",
      headline: "",
      sublabel: null,
      highlightRect: null,
      highlightLabel: null,
    })
  }, [onPresenceChange])

  const stopGeneration = React.useCallback(() => {
    runTokenRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    pendingUiConfirmRef.current?.resolve(false)
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setIsRunning(false)
    setRunStartedAtMs(null)
    clearPresence()
  }, [clearPresence])

  const lastScopeSessionRef = React.useRef(`${scopeKey}::${activeSession.id}`)
  React.useEffect(() => {
    const nextComposite = `${scopeKey}::${activeSession.id}`
    if (lastScopeSessionRef.current !== nextComposite) {
      lastScopeSessionRef.current = nextComposite
      stopGeneration()
    }
    setActiveRuntimeSessionId(
      runtimeSessionIdByUiSessionRef.current.get(activeSession.id) ?? null,
    )
  }, [scopeKey, activeSession.id, stopGeneration])

  React.useEffect(() => {
    if (stopRef) stopRef.current = stopGeneration
    return () => {
      if (stopRef) stopRef.current = null
    }
  }, [stopRef, stopGeneration])

  React.useEffect(() => {
    onRunningStateChange?.(isRunning)
  }, [isRunning, onRunningStateChange])

  // Smart stick-to-bottom scroll: only auto-scroll if user hasn't scrolled up to read!
  const lastTurnTextLen = activeSession.turns[activeSession.turns.length - 1]?.text.length ?? 0
  const lastTurnThinkLen = activeSession.turns[activeSession.turns.length - 1]?.thinkingText?.length ?? 0
  React.useEffect(() => {
    if (!isAtBottomRef.current) return
    scrollEndRef.current?.scrollIntoView({ behavior: "auto" })
  }, [activeSession.turns.length, lastTurnTextLen, lastTurnThinkLen, isRunning])

  const handleTranscriptScroll = React.useCallback(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = dist < 44
    isAtBottomRef.current = nearBottom
    setIsAtBottom(nearBottom)
  }, [])

  const scrollToBottom = React.useCallback(() => {
    isAtBottomRef.current = true
    setIsAtBottom(true)
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [])

  React.useEffect(() => () => stopGeneration(), [stopGeneration])

  const buildCoreHeaders = React.useCallback(
    (json = false): Record<string, string> => {
      const headers: Record<string, string> = { Accept: "application/json" }
      if (json) headers["Content-Type"] = "application/json"
      if (connection?.sessionToken) {
        headers["X-MS-Session"] = connection.sessionToken
      } else if (connection?.token) {
        headers["Authorization"] = `Bearer ${connection.token}`
      }
      return headers
    },
    [connection?.sessionToken, connection?.token],
  )

  const buildCurrentSliceLabel = React.useCallback((): string => {
    const st = viewContext.study
    if (!st) return "当前视口截图"
    const planeZh =
      st.activePlane === "axial"
        ? "轴位"
        : st.activePlane === "coronal"
          ? "冠状位"
          : "矢状位"
    return `${st.name} · ${planeZh} 第${st.sliceIndex + 1}/${st.sliceCount}层 · W/L ${st.windowWidth}/${st.windowLevel}`
  }, [viewContext.study])

  const handleAttachFiles = React.useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.type.startsWith("image/")).slice(0, 5)
    if (list.length === 0) return
    const encoded = await Promise.all(list.map(readImageFileAsDataUrl))
    const valid = encoded.filter((x): x is AgentChatImageAttachment => x !== null)
    if (valid.length > 0) {
      setAttachedImages((prev) => [...prev, ...valid].slice(0, 6))
    }
  }, [])

  const handleComposerPaste = React.useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items
      if (!items) return
      const imgFiles: File[] = []
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const f = item.getAsFile()
          if (f) imgFiles.push(f)
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault()
        void handleAttachFiles(imgFiles)
      }
    },
    [handleAttachFiles],
  )

  const adjustTextareaHeight = React.useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(132, Math.max(40, el.scrollHeight))}px`
  }, [])

  React.useEffect(() => {
    adjustTextareaHeight()
  }, [composerText, adjustTextareaHeight])

  const handleStartResize = (e: React.MouseEvent) => {
    e.preventDefault()
    setWideMode(false)
    const startX = e.clientX
    const startW = sidebarWidth
    const onMove = (mv: MouseEvent) => {
      const clamped = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(MAX_SIDEBAR_WIDTH, startW + (startX - mv.clientX)),
      )
      setSidebarWidth(clamped)
      try {
        window.localStorage.setItem(WIDTH_STORAGE_KEY, String(clamped))
      } catch {
        // ignore
      }
    }
    const onUp = () => {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
    }
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }

  const detailToScopedSession = React.useCallback(
    (detail: StudioAgentSessionDetail): ScopedAgentSession => ({
      id: detail.session.sessionId,
      title: detail.session.title,
      scopeKey: detail.session.scopeKey,
      ...(detail.session.forkedFromSessionId
        ? { forkedFrom: detail.session.forkedFromSessionId }
        : {}),
      turns: detail.turns as unknown as readonly AgentChatTurn[],
      compactedSummary: detail.compactedSummary ?? null,
      modelCalls: detail.modelCalls as unknown as readonly StudioModelCallRecord[],
      contextEvents: detail.contextEvents as unknown as readonly StudioContextEventRecord[],
      pendingOpenArtifactWakes: detail.pendingOpenArtifactWakes ?? [],
      createdAt: detail.session.createdAt,
      updatedAt: detail.session.updatedAt,
    }),
    [],
  )

  const mergeServerSummary = React.useCallback((summary: StudioAgentSessionSummary) => {
    setAllServerSessions((prev) => {
      const filtered = prev.filter((item) => item.sessionId !== summary.sessionId)
      return [summary, ...filtered].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      )
    })
  }, [])

  const persistSessionToServer = React.useCallback(
    async (
      targetScopeKey: string,
      session: ScopedAgentSession,
      meta?: {
        readonly projectId?: string | null
        readonly studyId?: string | null
        readonly modelId?: string | null
      },
    ): Promise<void> => {
      const conn = connectionRef.current
      if (!conn || !conn.baseUrl) return
      try {
        const saved = await saveStudioAgentSession(
          conn,
          session.id,
          {
            scopeKey: session.scopeKey || targetScopeKey,
            projectId: meta?.projectId ?? viewContextRef.current.activeProjectId ?? null,
            studyId: meta?.studyId ?? viewContextRef.current.study?.volumeId ?? null,
            title: session.title,
            forkedFromSessionId: session.forkedFrom ?? null,
            modelId: meta?.modelId ?? agentSettings.modelId ?? null,
            turns: session.turns as unknown as StudioAgentPersistedTurn[],
            compactedSummary: session.compactedSummary,
            modelCalls: session.modelCalls as unknown as Array<Record<string, unknown>>,
            contextEvents: session.contextEvents as unknown as Array<Record<string, unknown>>,
          },
          { fetchImpl },
        )
        hydratedSessionIdsRef.current.add(saved.session.sessionId)
        mergeServerSummary(saved.session)
      } catch {
        // Non-fatal in offline/mock test runs without session persistence mounted
      }
    },
    [agentSettings.modelId, fetchImpl, mergeServerSummary],
  )

  // Hydrate durable SQLite agent session history from server (survives refresh, restart, and port changes!)
  React.useEffect(() => {
    if (!open || !connectionBaseUrl) return
    const conn = connectionRef.current
    if (!conn) return
    const ctrl = new AbortController()
    const scopeNow = scopeKey

    void (async () => {
      try {
        const listRes = await listStudioAgentSessions(conn, {
          limit: 100,
          fetchImpl,
          signal: ctrl.signal,
        })
        if (ctrl.signal.aborted) return
        setAllServerSessions(listRes.sessions)

        const matchingScope = listRes.sessions.filter((s) => s.scopeKey === scopeNow)
        if (matchingScope.length === 0 || hydratedScopesRef.current.has(scopeNow)) {
          return
        }
        hydratedScopesRef.current.add(scopeNow)

        const latestSummary = matchingScope[0]!
        const latestDetail = await getStudioAgentSession(
          conn,
          latestSummary.sessionId,
          { fetchImpl, signal: ctrl.signal },
        ).catch(() => null)
        if (ctrl.signal.aborted) return

        const hydratedList: ScopedAgentSession[] = matchingScope.map((summary) => {
          if (latestDetail && summary.sessionId === latestDetail.session.sessionId) {
            hydratedSessionIdsRef.current.add(summary.sessionId)
            return detailToScopedSession(latestDetail)
          }
          return {
            id: summary.sessionId,
            title: summary.title,
            scopeKey: summary.scopeKey,
            ...(summary.forkedFromSessionId
              ? { forkedFrom: summary.forkedFromSessionId }
              : {}),
            turns: [],
            compactedSummary: null,
            modelCalls: [],
            contextEvents: [],
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
          }
        })

        setSessionsByScope((prev) => {
          const cur = prev[scopeNow]
          // Don't overwrite an already active in-memory conversation with turns
          if (cur && cur.some((s) => s.turns.length > 0)) {
            const curIds = new Set(cur.map((s) => s.id))
            const additions = hydratedList.filter((s) => !curIds.has(s.id))
            return additions.length > 0
              ? { ...prev, [scopeNow]: [...cur, ...additions] }
              : prev
          }
          return { ...prev, [scopeNow]: hydratedList }
        })
        setActiveSessionByScope((prev) =>
          prev[scopeNow] ? prev : { ...prev, [scopeNow]: latestSummary.sessionId },
        )
      } catch {
        // Non-fatal when server session routes are unavailable in minimal mocks
      }
    })()

    return () => {
      ctrl.abort()
    }
  }, [
    open,
    connectionBaseUrl,
    connectionSessionToken,
    connectionToken,
    scopeKey,
    fetchImpl,
    detailToScopedSession,
  ])

  // Subscribe to Open Artifacts daemon status, host-open, artifact changes & two-way wakes
  React.useEffect(() => {
    if (!open || !connectionBaseUrl) return
    const conn = connectionRef.current
    if (!conn) return
    const ctrl = new AbortController()

    void getOpenArtifactStatus(conn, { fetchImpl, signal: ctrl.signal })
      .then((st) => {
        if (!ctrl.signal.aborted) setOpenArtifactStatus(st)
      })
      .catch(() => undefined)

    const unsubscribe = subscribeOpenArtifactEvents(conn, {
      fetchImpl,
      onEvent: (evt) => {
        if (evt.type === "state") {
          setOpenArtifactStatus((prev) =>
            prev
              ? {
                  ...prev,
                  daemonState: evt.daemonState,
                  daemonUrl: evt.daemonUrl,
                  daemonVersion: evt.daemonVersion ?? prev.daemonVersion,
                  daemonError: evt.daemonError,
                  embedOrigins: evt.embedOrigins,
                }
              : prev,
          )
        } else if (evt.type === "host-open") {
          onOpenArtifactRef.current?.(
            {
              artifactId: evt.artifactId,
              url: evt.url,
              viewUrl: evt.viewUrl,
              title: evt.title,
              artifactType: evt.artifactType ?? "page",
            },
            evt.embedOrigins,
          )
        } else if (evt.type === "artifact-changed") {
          void getOpenArtifactStatus(conn, { fetchImpl })
            .then((st) => setOpenArtifactStatus(st))
            .catch(() => undefined)
        } else if (evt.type === "wake") {
          const wake = evt.wake
          setSessionsByScope((prev) => {
            const next: Record<string, readonly ScopedAgentSession[]> = {}
            let matched = false
            for (const [k, list] of Object.entries(prev)) {
              next[k] = list.map((s) => {
                if (s.id !== wake.sessionId) return s
                matched = true
                const existing = s.pendingOpenArtifactWakes ?? []
                if (existing.some((w) => w.wakeId === wake.wakeId)) return s
                return {
                  ...s,
                  pendingOpenArtifactWakes: [...existing, wake],
                }
              })
            }
            return matched ? next : prev
          })
          setAllServerSessions((prev) =>
            prev.map((s) =>
              s.sessionId === wake.sessionId
                ? { ...s, pendingWakeCount: s.pendingWakeCount + 1 }
                : s,
            ),
          )
        }
      },
    })

    return () => {
      ctrl.abort()
      unsubscribe()
    }
  }, [
    open,
    connectionBaseUrl,
    connectionSessionToken,
    connectionToken,
    fetchImpl,
  ])

  const handleSelectHistorySession = React.useCallback(
    async (sessionId: string) => {
      const conn = connectionRef.current
      let targetScope = scopeKey
      const foundInMemory = Object.entries(sessionsByScope).find(([, list]) =>
        list.some((s) => s.id === sessionId),
      )
      if (foundInMemory) {
        targetScope = foundInMemory[0]
      }
      if (conn && !hydratedSessionIdsRef.current.has(sessionId)) {
        try {
          const detail = await getStudioAgentSession(conn, sessionId, { fetchImpl })
          hydratedSessionIdsRef.current.add(sessionId)
          const hydrated = detailToScopedSession(detail)
          targetScope = scopeKey
          setSessionsByScope((prev) => {
            const cur = prev[targetScope] ?? []
            const exists = cur.some((s) => s.id === sessionId)
            return {
              ...prev,
              [targetScope]: exists
                ? cur.map((s) => (s.id === sessionId ? hydrated : s))
                : [hydrated, ...cur],
            }
          })
          mergeServerSummary(detail.session)
        } catch {
          // fallback to in-memory session
        }
      }
      setActiveSessionByScope((prev) => ({ ...prev, [scopeKey]: sessionId }))
    },
    [scopeKey, sessionsByScope, fetchImpl, detailToScopedSession, mergeServerSummary],
  )

  React.useEffect(() => {
    if (
      !externalSessionSelect ||
      externalSessionSelect.nonce === lastExternalSessionNonceRef.current
    ) {
      return
    }
    lastExternalSessionNonceRef.current = externalSessionSelect.nonce
    void handleSelectHistorySession(externalSessionSelect.sessionId)
  }, [externalSessionSelect, handleSelectHistorySession])

  const handleSearchHistorySessions = React.useCallback(
    async (
      query: string,
      mode: "scope" | "all",
    ): Promise<readonly StudioAgentSessionSearchMatch[]> => {
      const conn = connectionRef.current
      if (conn) {
        try {
          const res = await listStudioAgentSessions(conn, {
            q: query,
            scopeKey: mode === "scope" ? scopeKey : undefined,
            limit: 30,
            fetchImpl,
          })
          if (res.matches) return res.matches
        } catch {
          // fallback to local in-memory search
        }
      }
      const lower = query.trim().toLowerCase()
      if (!lower) return []
      const pool =
        mode === "scope"
          ? scopeSessions
          : Object.values(sessionsByScope).flat()
      const hits: StudioAgentSessionSearchMatch[] = []
      for (const s of pool) {
        const summary: StudioAgentSessionSummary = {
          sessionId: s.id,
          scopeKey: s.scopeKey ?? scopeKey,
          workspaceId: viewContext.workspaceId || "default",
          projectId: viewContext.activeProjectId ?? null,
          studyId: viewContext.study?.volumeId ?? null,
          title: s.title,
          forkedFromSessionId: s.forkedFrom ?? null,
          turnCount: s.turns.length,
          lastMessagePreview: s.turns.at(-1)?.text.slice(0, 120) ?? "",
          modelId: agentSettings.modelId,
          pendingWakeCount: s.pendingOpenArtifactWakes?.length ?? 0,
          createdAt: s.createdAt ?? new Date().toISOString(),
          updatedAt: s.updatedAt ?? new Date().toISOString(),
        }
        if (s.title.toLowerCase().includes(lower)) {
          hits.push({ session: summary, matchedIn: "title", snippet: s.title })
          continue
        }
        const hitTurn = s.turns.find((t) => t.text.toLowerCase().includes(lower))
        if (hitTurn) {
          hits.push({
            session: summary,
            matchedIn: "content",
            snippet: hitTurn.text.slice(0, 140),
          })
        }
      }
      return hits
    },
    [
      scopeKey,
      fetchImpl,
      scopeSessions,
      sessionsByScope,
      viewContext.workspaceId,
      viewContext.activeProjectId,
      viewContext.study?.volumeId,
      agentSettings.modelId,
    ],
  )

  const handleRenameHistorySession = React.useCallback(
    async (sessionId: string, title: string) => {
      const clean = title.trim()
      if (!clean) return
      setSessionsByScope((prev) => {
        const next: Record<string, readonly ScopedAgentSession[]> = {}
        for (const [k, list] of Object.entries(prev)) {
          next[k] = list.map((s) => (s.id === sessionId ? { ...s, title: clean } : s))
        }
        return next
      })
      setAllServerSessions((prev) =>
        prev.map((s) => (s.sessionId === sessionId ? { ...s, title: clean } : s)),
      )
      const conn = connectionRef.current
      if (conn) {
        try {
          const updated = await renameStudioAgentSession(conn, sessionId, clean, {
            fetchImpl,
          })
          mergeServerSummary(updated.session)
        } catch {
          // non-fatal
        }
      }
    },
    [fetchImpl, mergeServerSummary],
  )

  const handleForkHistorySession = React.useCallback(
    async (sessionId: string) => {
      const conn = connectionRef.current
      if (conn) {
        try {
          const forkedDetail = await forkStudioAgentSession(conn, sessionId, undefined, {
            fetchImpl,
          })
          const forked = detailToScopedSession(forkedDetail)
          hydratedSessionIdsRef.current.add(forked.id)
          setSessionsByScope((prev) => ({
            ...prev,
            [scopeKey]: [forked, ...(prev[scopeKey] ?? scopeSessions)],
          }))
          setActiveSessionByScope((prev) => ({ ...prev, [scopeKey]: forked.id }))
          mergeServerSummary(forkedDetail.session)
          return
        } catch {
          // fallback to local fork below
        }
      }
      const source = scopeSessions.find((s) => s.id === sessionId) ?? activeSession
      const nextId = `fork-${Date.now()}`
      const forked: ScopedAgentSession = {
        id: nextId,
        title: `${source.title} (分支)`,
        scopeKey,
        forkedFrom: source.id,
        turns: [...source.turns],
        compactedSummary: source.compactedSummary,
        modelCalls: [...source.modelCalls],
        contextEvents: [...source.contextEvents],
        updatedAt: new Date().toISOString(),
      }
      setSessionsByScope((prev) => ({
        ...prev,
        [scopeKey]: [forked, ...(prev[scopeKey] ?? scopeSessions)],
      }))
      setActiveSessionByScope((prev) => ({ ...prev, [scopeKey]: nextId }))
      void persistSessionToServer(scopeKey, forked)
    },
    [
      scopeKey,
      scopeSessions,
      activeSession,
      fetchImpl,
      detailToScopedSession,
      mergeServerSummary,
      persistSessionToServer,
    ],
  )

  const handleDeleteHistorySession = React.useCallback(
    async (sessionId: string) => {
      const conn = connectionRef.current
      if (conn) {
        await deleteStudioAgentSession(conn, sessionId, { fetchImpl }).catch(
          () => undefined,
        )
      }
      hydratedSessionIdsRef.current.delete(sessionId)
      setAllServerSessions((prev) =>
        prev.filter((s) => s.sessionId !== sessionId),
      )
      setSessionsByScope((prev) => {
        const next: Record<string, readonly ScopedAgentSession[]> = {}
        for (const [k, list] of Object.entries(prev)) {
          next[k] = list.filter((s) => s.id !== sessionId)
        }
        return next
      })
      setActiveSessionByScope((prev) => {
        if (prev[scopeKey] !== sessionId) return prev
        const remaining = (sessionsByScope[scopeKey] ?? []).filter(
          (s) => s.id !== sessionId,
        )
        const copy = { ...prev }
        if (remaining[0]) {
          copy[scopeKey] = remaining[0].id
        } else {
          delete copy[scopeKey]
        }
        return copy
      })
    },
    [fetchImpl, scopeKey, sessionsByScope],
  )

  const handleExportHistorySession = React.useCallback(
    async (sessionId: string) => {
      const conn = connectionRef.current
      let filename = `${sessionId}.md`
      let markdown = ""
      if (conn) {
        try {
          const exported = await exportStudioAgentSessionMarkdown(conn, sessionId, {
            fetchImpl,
          })
          filename = exported.filename
          markdown = exported.markdown
        } catch {
          // fallback below
        }
      }
      if (!markdown) {
        const target =
          scopeSessions.find((s) => s.id === sessionId) ?? activeSession
        filename = `${target.title.replace(/[^\w\u4e00-\u9fff-]+/g, "-") || target.id}.md`
        markdown = [
          `# ${target.title}`,
          "",
          ...target.turns.flatMap((t) => [
            `## ${t.role === "user" ? "用户" : "助手"} (${t.timestamp})`,
            "",
            t.text,
            "",
          ]),
        ].join("\n")
      }
      if (typeof document !== "undefined" && typeof URL !== "undefined") {
        const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" })
        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        a.download = filename
        a.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    },
    [fetchImpl, scopeSessions, activeSession],
  )

  const handleDismissWake = React.useCallback(
    async (sessionId: string, wakeId: string) => {
      setSessionsByScope((prev) => {
        const next: Record<string, readonly ScopedAgentSession[]> = {}
        for (const [k, list] of Object.entries(prev)) {
          next[k] = list.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  pendingOpenArtifactWakes: (
                    s.pendingOpenArtifactWakes ?? []
                  ).filter((w) => w.wakeId !== wakeId),
                }
              : s,
          )
        }
        return next
      })
      setAllServerSessions((prev) =>
        prev.map((s) =>
          s.sessionId === sessionId
            ? { ...s, pendingWakeCount: Math.max(0, s.pendingWakeCount - 1) }
            : s,
        ),
      )
      const conn = connectionRef.current
      if (conn) {
        await dismissStudioOpenArtifactWake(conn, sessionId, wakeId, {
          fetchImpl,
        }).catch(() => undefined)
      }
    },
    [fetchImpl],
  )

  const scopeHistorySummaries = React.useMemo<readonly StudioAgentSessionSummary[]>(() => {
    const byId = new Map<string, StudioAgentSessionSummary>()
    for (const s of allServerSessions) {
      if (s.scopeKey === scopeKey) {
        byId.set(s.sessionId, s)
      }
    }
    for (const local of scopeSessions) {
      if (local.turns.length === 0 && !byId.has(local.id)) continue
      const existing = byId.get(local.id)
      byId.set(local.id, {
        sessionId: local.id,
        scopeKey: local.scopeKey ?? scopeKey,
        workspaceId: existing?.workspaceId ?? (viewContext.workspaceId || "default"),
        projectId: existing?.projectId ?? viewContext.activeProjectId ?? null,
        studyId: existing?.studyId ?? viewContext.study?.volumeId ?? null,
        title: local.title,
        forkedFromSessionId: local.forkedFrom ?? existing?.forkedFromSessionId ?? null,
        turnCount: Math.max(local.turns.length, existing?.turnCount ?? 0),
        lastMessagePreview:
          local.turns.at(-1)?.text.replace(/\s+/g, " ").trim().slice(0, 140) ||
          existing?.lastMessagePreview ||
          "",
        modelId: existing?.modelId ?? agentSettings.modelId,
        pendingWakeCount:
          local.pendingOpenArtifactWakes?.length ?? existing?.pendingWakeCount ?? 0,
        createdAt: local.createdAt ?? existing?.createdAt ?? new Date().toISOString(),
        updatedAt: local.updatedAt ?? existing?.updatedAt ?? new Date().toISOString(),
      })
    }
    return Array.from(byId.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    )
  }, [
    allServerSessions,
    scopeKey,
    scopeSessions,
    viewContext.workspaceId,
    viewContext.activeProjectId,
    viewContext.study?.volumeId,
    agentSettings.modelId,
  ])

  const allHistorySummaries = React.useMemo<readonly StudioAgentSessionSummary[]>(() => {
    const byId = new Map<string, StudioAgentSessionSummary>()
    for (const s of allServerSessions) byId.set(s.sessionId, s)
    for (const s of scopeHistorySummaries) byId.set(s.sessionId, s)
    return Array.from(byId.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    )
  }, [allServerSessions, scopeHistorySummaries])

  const startNewSession = () => {
    const nextId = `sess-${Date.now()}`
    const nowIso = new Date().toISOString()
    const nextSession: ScopedAgentSession = {
      id: nextId,
      title: `${scopeTitle} #${scopeSessions.length + 1}`,
      scopeKey,
      turns: [],
      compactedSummary: null,
      modelCalls: [],
      contextEvents: [],
      pendingOpenArtifactWakes: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    hydratedSessionIdsRef.current.add(nextId)
    setSessionsByScope((prev) => ({
      ...prev,
      [scopeKey]: [nextSession, ...(prev[scopeKey] ?? scopeSessions)],
    }))
    setActiveSessionByScope((prev) => ({ ...prev, [scopeKey]: nextId }))
    setOpenMenu("none")
  }

  const forkCurrentSession = () => {
    setOpenMenu("none")
    void handleForkHistorySession(activeSession.id)
  }

  const handleCompactContext = React.useCallback(() => {
    updateActiveSession((sess) => {
      if (sess.turns.length <= 2) return sess
      const dropped = sess.turns.slice(0, -2)
      const kept = sess.turns.slice(-2)
      const reclaimedTokens = dropped.reduce(
        (acc, t) => acc + estimateTextTokens(t.text) + estimateTextTokens(t.thinkingText ?? ""),
        0,
      )
      const summaryLines = [
        `[结构化历史压缩 · 概括 ${dropped.length} 条早期对话]`,
        ...dropped.slice(-4).map((t) => `- ${t.role === "user" ? "用户" : "助手"}: ${t.text.slice(0, 80)}`),
      ].join("\n")
      const nextCompacted = sess.compactedSummary
        ? `${sess.compactedSummary}\n${summaryLines}`
        : summaryLines
      const backingStorage = runtimeStorageBySessionRef.current.get(sess.id)
      const backingSessionId = runtimeSessionIdByUiSessionRef.current.get(sess.id)
      if (backingStorage && backingSessionId) {
        void compactSidebarRuntimeSession(backingStorage, backingSessionId, nextCompacted, 2)
      }
      const nextSeq = sess.modelCalls.length + 1
      const compactCall = buildContextSnapshot({
        id: `call-compact-${Date.now()}`,
        seq: nextSeq,
        model: agentSettings.modelId,
        purpose: "COMPACTION",
        durationMs: 42,
        viewContext,
        compactedSummary: nextCompacted,
        turns: kept,
        uiSdkAgent: activeUiSdkAgent,
      })
      const ev: StudioContextEventRecord = {
        id: `ev-compact-${Date.now()}`,
        kind: "COMPACT",
        createdAt: new Date().toISOString(),
        afterCallSeq: Math.max(1, nextSeq - 1),
        removedCount: dropped.length,
        reclaimedTokens: Math.max(200, reclaimedTokens),
        summarizedByModel: false,
      }
      return {
        ...sess,
        turns: kept,
        compactedSummary: nextCompacted,
        modelCalls: [...sess.modelCalls, compactCall],
        contextEvents: [ev, ...sess.contextEvents],
      }
    })
  }, [updateActiveSession, agentSettings.modelId, viewContext])

  const handleResetContext = React.useCallback(() => {
    stopGeneration()
    runtimeStorageBySessionRef.current.delete(activeSession.id)
    runtimeSessionIdByUiSessionRef.current.delete(activeSession.id)
    setActiveRuntimeSessionId(null)
    try {
      window.localStorage?.removeItem(
        `ms-studio-agent-runtime:v1:${encodeURIComponent(`${scopeKey}:${activeSession.id}`)}`,
      )
    } catch {
    }
    updateActiveSession((sess) => {
      const removedCount = sess.turns.length
      const reclaimedTokens = sess.turns.reduce((acc, t) => acc + estimateTextTokens(t.text), 0)
      const ev: StudioContextEventRecord = {
        id: `ev-reset-${Date.now()}`,
        kind: "RESET",
        createdAt: new Date().toISOString(),
        afterCallSeq: Math.max(1, sess.modelCalls.length),
        removedCount,
        reclaimedTokens,
        summarizedByModel: false,
      }
      return {
        ...sess,
        turns: [],
        compactedSummary: null,
        contextEvents: [ev, ...sess.contextEvents],
      }
    })
  }, [updateActiveSession, stopGeneration, scopeKey, activeSession.id])

  const coreJobIdsRef = React.useRef<Set<string>>(new Set())

  const cancelLocalAiJob = React.useCallback(
    async (jobId: string) => {
      if (!connection) return
      const wsId = viewContextRef.current.workspaceId || connection.workspaceId
      if (coreJobIdsRef.current.has(jobId) && wsId) {
        try {
          const client = createStudioClient({ ...connection, workspaceId: wsId }, fetchImpl)
          await client.cancelJob(jobId, { workspaceId: wsId })
          return
        } catch {
          // fall through to legacy cancel
        }
      }
      const base = connection.baseUrl.replace(/\/+$/, "")
      try {
        await (fetchImpl ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args)))(
          `${base}/v1/cases/jobs/${encodeURIComponent(jobId)}/cancel`,
          { method: "POST", headers: buildCoreHeaders() },
        )
      } catch {
        // ignore cancel error
      }
    },
    [buildCoreHeaders, connection, fetchImpl],
  )

  const subscribeCoreAiJob = React.useCallback(
    async (opts: {
      readonly jobId: string
      readonly workspaceId: string
      readonly projectId?: string
      readonly kind: AgentLiveJobState["kind"]
      readonly title: string
      readonly startedAtMs: number
      readonly signal?: AbortSignal
      readonly onUpdate: (state: AgentLiveJobState) => void
    }): Promise<{
      readonly status: AgentLiveJobState["status"]
      readonly message: string
      readonly error: string | null
      readonly result: Record<string, unknown> | null
      readonly logs: readonly string[]
    }> => {
      if (!connection) {
        return { status: "failed", message: "未连接到 Core 服务", error: "未连接到 Core 服务", result: null, logs: [] }
      }
      coreJobIdsRef.current.add(opts.jobId)
      const client = createStudioClient(
        { ...connection, workspaceId: opts.workspaceId },
        fetchImpl,
      )
      const ac = new AbortController()
      let lastSeq = 0
      let finalized = false
      let lastProgress = 5
      let lastPhase = opts.kind === "download-model" ? "weights" : "preparing"
      let lastMessage = "Core AI 任务已入队…"

      const onParentAbort = () => {
        void client.cancelJob(opts.jobId, { workspaceId: opts.workspaceId }).catch(() => {})
        ac.abort()
      }
      opts.signal?.addEventListener("abort", onParentAbort, { once: true })

      const reconcile = async () => {
        const latest = await client.getJob(opts.jobId, {
          workspaceId: opts.workspaceId,
        })
        lastProgress =
          latest.status === "succeeded"
            ? 100
            : (latest.progress?.percent ?? lastProgress)
        lastPhase = latest.progress?.phase ?? latest.status
        lastMessage =
          latest.progress?.message ??
          latest.error?.message ??
          (latest.status === "succeeded" ? "AI 任务已完成" : latest.status)
        opts.onUpdate({
          jobId: opts.jobId,
          kind: opts.kind,
          title: opts.title,
          status: latest.status,
          progress: lastProgress,
          phase: lastPhase,
          message: lastMessage,
          logs: [],
          startedAtMs: opts.startedAtMs,
        })
        return latest
      }

      try {
        let attempts = 0
        while (!finalized && !ac.signal.aborted && attempts < 5) {
          attempts += 1
          try {
            for await (const msg of client.subscribeEvents({
              workspaceId: opts.workspaceId,
              ...(opts.projectId ? { projectId: opts.projectId } : {}),
              ...(lastSeq > 0 ? { afterSeq: lastSeq } : {}),
              follow: true,
              reconnect: false,
              signal: ac.signal,
            })) {
              if (ac.signal.aborted || finalized) break
              if (msg.kind !== "event") continue
              const evt = msg.event
              if (typeof evt.sequence === "number" && evt.sequence > lastSeq) {
                lastSeq = evt.sequence
              }
              const evtJobId =
                evt.jobId ??
                (typeof evt.payload.jobId === "string" ? evt.payload.jobId : null)
              if (evtJobId !== opts.jobId) continue

              if (
                evt.eventType === "job.succeeded" ||
                evt.eventType === "job.failed" ||
                evt.eventType === "job.cancelled"
              ) {
                const latest = await reconcile()
                finalized = true
                return {
                  status: latest.status,
                  message: lastMessage,
                  error: latest.error?.message ?? null,
                  result:
                    latest.result && typeof latest.result === "object"
                      ? (latest.result as Record<string, unknown>)
                      : null,
                  logs: [],
                }
              }

              const prog = evt.payload.progress as
                | { percent?: number; phase?: string; message?: string }
                | undefined
              lastProgress =
                typeof prog?.percent === "number"
                  ? Math.max(lastProgress, prog.percent)
                  : lastProgress
              lastPhase = prog?.phase ?? lastPhase
              lastMessage = prog?.message ?? lastMessage
              opts.onUpdate({
                jobId: opts.jobId,
                kind: opts.kind,
                title: opts.title,
                status:
                  evt.eventType === "job.validating"
                    ? "validating"
                    : evt.eventType === "job.cancelling"
                      ? "cancelling"
                      : "running",
                progress: lastProgress,
                phase: lastPhase,
                message: lastMessage,
                logs: [],
                startedAtMs: opts.startedAtMs,
              })
            }
          } catch {
            // Reconcile authoritative Core job state on SSE drop
          }

          if (opts.signal?.aborted) {
            const cancelled: AgentLiveJobState = {
              jobId: opts.jobId,
              kind: opts.kind,
              title: opts.title,
              status: "cancelled",
              progress: lastProgress,
              phase: "cancelled",
              message: "已手动停止任务",
              logs: [],
              startedAtMs: opts.startedAtMs,
            }
            opts.onUpdate(cancelled)
            return {
              status: "cancelled",
              message: "已手动停止任务",
              error: null,
              result: null,
              logs: [],
            }
          }

          const latest = await reconcile()
          if (
            latest.status === "succeeded" ||
            latest.status === "failed" ||
            latest.status === "cancelled"
          ) {
            finalized = true
            return {
              status: latest.status,
              message: lastMessage,
              error: latest.error?.message ?? null,
              result:
                latest.result && typeof latest.result === "object"
                  ? (latest.result as Record<string, unknown>)
                  : null,
              logs: [],
            }
          }
          await new Promise((r) => window.setTimeout(r, Math.min(1500, 300 * attempts)))
        }
        const finalSnap = await reconcile()
        return {
          status: finalSnap.status,
          message: lastMessage,
          error: finalSnap.error?.message ?? null,
          result:
            finalSnap.result && typeof finalSnap.result === "object"
              ? (finalSnap.result as Record<string, unknown>)
              : null,
          logs: [],
        }
      } finally {
        opts.signal?.removeEventListener("abort", onParentAbort)
        coreJobIdsRef.current.delete(opts.jobId)
      }
    },
    [connection, fetchImpl],
  )

  const pollLocalAiJob = React.useCallback(
    async (opts: {
      readonly jobId: string
      readonly kind: AgentLiveJobState["kind"]
      readonly title: string
      readonly startedAtMs: number
      readonly maxTicks?: number
      readonly signal?: AbortSignal
      readonly onUpdate: (state: AgentLiveJobState) => void
    }): Promise<{
      readonly status: AgentLiveJobState["status"]
      readonly message: string
      readonly error: string | null
      readonly result: Record<string, unknown> | null
      readonly logs: readonly string[]
    }> => {
      if (!connection) {
        return { status: "failed", message: "未连接到 Core 服务", error: "未连接到 Core 服务", result: null, logs: [] }
      }
      const base = connection.baseUrl.replace(/\/+$/, "")
      const maxTicks = opts.maxTicks ?? 480
      let lastLogs: readonly string[] = []
      let lastMsg = "运行中…"
      for (let tick = 0; tick < maxTicks; tick += 1) {
        if (opts.signal?.aborted) {
          await cancelLocalAiJob(opts.jobId)
          const cancelled: AgentLiveJobState = {
            jobId: opts.jobId,
            kind: opts.kind,
            title: opts.title,
            status: "cancelled",
            progress: 0,
            phase: "cancelled",
            message: "已手动停止任务",
            logs: lastLogs,
            startedAtMs: opts.startedAtMs,
          }
          opts.onUpdate(cancelled)
          return { status: "cancelled", message: "已手动停止任务", error: null, result: null, logs: lastLogs }
        }
        await new Promise((r) => window.setTimeout(r, 850))
        try {
          const pollRes = await (fetchImpl ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args)))(
            `${base}/v1/cases/jobs/${encodeURIComponent(opts.jobId)}`,
            { headers: buildCoreHeaders() },
          )
          if (!pollRes.ok) continue
          const pollBody = (await pollRes.json().catch(() => ({}))) as {
            ok?: boolean
            data?: {
              status: AgentLiveJobState["status"]
              progress: number
              phase?: string
              message: string
              logs?: readonly string[]
              result?: Record<string, unknown> | null
              error?: string | null
            }
          }
          const jd = pollBody.data
          if (!jd) continue
          lastLogs = Array.isArray(jd.logs) ? jd.logs : lastLogs
          lastMsg = jd.error || jd.message || lastMsg
          opts.onUpdate({
            jobId: opts.jobId,
            kind: opts.kind,
            title: opts.title,
            status: jd.status,
            progress: jd.progress,
            phase: jd.phase ?? "running",
            message: lastMsg,
            logs: lastLogs,
            startedAtMs: opts.startedAtMs,
          })
          if (jd.status === "succeeded" || jd.status === "failed" || jd.status === "cancelled") {
            return {
              status: jd.status,
              message: lastMsg,
              error: jd.error ?? null,
              result: jd.result ?? null,
              logs: lastLogs,
            }
          }
        } catch {
          // transient poll retry
        }
      }
      return { status: "failed", message: "等待本地任务超时", error: "等待本地任务超时", result: null, logs: lastLogs }
    },
    [buildCoreHeaders, cancelLocalAiJob, connection, fetchImpl],
  )

  const flashHighlight = React.useCallback(
    (res: StudioUiCommandExecutionResult, headline: string, sublabel: string) => {
      if (!agentSettings.agentPresenceEffects) return
      const rect = res.highlightTarget?.getBoundingClientRect()
      onPresenceChange?.({
        active: true,
        phase: "navigate",
        headline,
        sublabel,
        highlightRect:
          rect && rect.width > 0 && rect.height > 0
            ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
            : null,
        highlightLabel: res.highlightLabel ?? null,
      })
    },
    [agentSettings.agentPresenceEffects, onPresenceChange],
  )

  const starterPrompts = React.useMemo<readonly string[]>(() => {
    const st = viewContext.study
    if (!st) {
      const firstStudy = viewContext.studies[0]
      return [
        firstStudy
          ? `打开「${firstStudy.name}」，切到肝窗帮我自主翻层看看有没有可疑病灶`
          : "打开案例目录与 uv 脚本，查看可运行临床案例",
        "总结当前工作空间项目列表并检查审核队列",
        "切换深色模式并打开全局搜索",
      ]
    }
    const smallestSeg = [...st.segments]
      .filter((s) => s.volumeMl > 0)
      .sort((a, b) => a.volumeMl - b.volumeMl)[0]
    if (!smallestSeg) {
      return [
        "帮我自主查看当前 CT 切片（可切肝窗连续扫几层），筛查有无可疑低密度灶或占位",
        "检查本机可用的 AI 分割模型，并帮我发起当前 CT 的自动分割与 3D 重建",
        "结合当前十字线附近解剖结构与密度分布，起草一份规范的初步阅片记录",
      ]
    }
    return [
      `定位「${smallestSeg.label}」切到合适窗宽亲自查看边界，并评估分割贴合度`,
      "结合已载入分割的体积、体素数与物理间距，生成表格化临床定量报告",
      "切换全屏 3D 冰川透视，或发起正式 3D 表面重建（需审批）",
    ]
  }, [viewContext.study, viewContext.studies])

  const executePrompt = async (
    rawText: string,
    options: { readonly forceAttachSlice?: boolean; readonly explicitImages?: readonly AgentChatImageAttachment[] } = {},
  ) => {
    const trimmed = rawText.trim()
    const manualImages = options.explicitImages ?? attachedImages
    if ((!trimmed && manualImages.length === 0) || isRunning) return

    if (trimmed === "/context") {
      setContextOpen(true)
      setComposerText("")
      return
    }
    if (trimmed === "/segment") {
      onOpenLocalAiSegSheet?.()
      setComposerText("")
      return
    }
    if (trimmed === "/settings") {
      if (onOpenSettings) {
        onOpenSettings()
      } else {
        onDispatchCommand({ type: "navigate-view", view: "settings" })
      }
      setComposerText("")
      return
    }
    if (trimmed === "/side") {
      setSideChatOpen(true)
      setComposerText("")
      return
    }
    if (trimmed === "/compact") {
      handleCompactContext()
      setComposerText("")
      return
    }
    if (trimmed === "/case") {
      onDispatchCommand({ type: "navigate-view", view: "cases" })
      setComposerText("")
      return
    }
    if (trimmed === "/reset") {
      handleResetContext()
      setComposerText("")
      return
    }

    let normalizedPrompt = trimmed
    if (/^\/artifact(?:\s|$)/i.test(trimmed)) {
      const rest = trimmed.replace(/^\/artifact\s*/i, "").trim()
      const parts = rest.split(/\s+/)
      const maybeType = parts[0]?.toLowerCase() ?? ""
      const typeMeta = findOpenArtifactTypeMeta(maybeType)
      if (typeMeta) {
        const userTopic = parts.slice(1).join(" ").trim()
        normalizedPrompt = userTopic
          ? `${typeMeta.zhPrompt}${userTopic}`
          : `${typeMeta.zhPrompt}请结合当前检查影像和定量结果生成内容`
      } else if (rest) {
        normalizedPrompt = `请使用 Open Artifacts 为我制作：${rest}`
      } else {
        setOpenMenu("artifacts")
        setComposerText("")
        return
      }
    }

    // Only attach CT slice upfront when explicitly triggered (e.g. spatial anchor handoff or opt-in setting).
    // Normally the Agent autonomously calls `vision_inspect_slice` / `vision_inspect_multislice` on demand!
    const effectiveImages: AgentChatImageAttachment[] = [...manualImages]
    const shouldAutoSlice =
      viewContext.study !== null &&
      (options.forceAttachSlice === true ||
        (agentSettings.autoAttachSliceVision && effectiveImages.length === 0))
    if (shouldAutoSlice) {
      const liveSlicePng = onCaptureViewport()
      if (liveSlicePng) {
        effectiveImages.push({
          dataUrl: liveSlicePng,
          label: buildCurrentSliceLabel(),
        })
      }
    }

    const effectivePrompt =
      normalizedPrompt || "请结合我附带的医学影像/截图进行详细观察与分析。"
    const turnToken = ++runTokenRef.current
    const turnScopeKey = scopeKey
    const turnUiSessionId = activeSession.id
    const turnOriginViewContext = viewContextRef.current
    const turnOriginProjectId =
      turnOriginViewContext.study?.projectId ?? turnOriginViewContext.activeProjectId
    const [originVolIdRaw, originVolRevRaw] = (
      turnOriginViewContext.study?.volumeRefLabel ?? ""
    ).split("@")
    const turnOriginVolumeId =
      turnOriginViewContext.study?.volumeId ?? (originVolIdRaw || undefined)
    const turnOriginVolumeRevision =
      turnOriginViewContext.study?.volumeRevision ?? (Number(originVolRevRaw) || 1)
    const turnOriginPixelAccess = modelPixelAccessAuthorized
    const priorUiTurns = activeSession.turns
    const priorCompactedSummary = activeSession.compactedSummary
    const humanDeltaCtx = activeUiSdkAgent.peekHumanDeltaContext()
    const tStart = performance.now()
    const startedAtMs = Date.now()
    const now = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    const userTurn: AgentChatTurn = {
      id: `u-${Date.now()}`,
      role: "user",
      text: effectivePrompt,
      timestamp: now,
      ...(effectiveImages.length > 0 ? { images: effectiveImages } : {}),
    }

    const assistantTurnId = `a-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    const initialSteps: WorkProcessStep[] = [
      {
        id: `st-ctx-${Date.now()}`,
        tool: "ui_get_platform_state",
        domain: "ui-bridge",
        ok: true,
        summary: viewContext.study
          ? `${viewContext.study.name} · ${viewContext.study.hangingLayout.toUpperCase()} · 层 ${viewContext.study.sliceIndex + 1}/${viewContext.study.sliceCount} · W/L ${viewContext.study.windowWidth}/${viewContext.study.windowLevel}${effectiveImages.length > 0 ? ` · 附带 ${effectiveImages.length} 张实时图像` : ""}`
          : `view=${viewContext.activeView} · ${viewContext.projects.length} 项目 · ${viewContext.studies.length} 检查${effectiveImages.length > 0 ? ` · 附带 ${effectiveImages.length} 张图片` : ""}`,
        durationMs: 12,
      },
    ]

    const liveAssistantTurn: AgentChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      text: "",
      timestamp: now,
      thinkingText: "",
      workSteps: initialSteps,
      streaming: true,
      startedAtMs,
      providerLabel: formatActiveAgentEngineBadge(agentSettings),
      modelLabel: agentSettings.modelId,
    }

    const nextTurnsWithUser = [...activeSession.turns, userTurn]
    isAtBottomRef.current = true
    setIsAtBottom(true)
    updateActiveSession((s) => ({
      ...s,
      turns: [...nextTurnsWithUser, liveAssistantTurn],
    }))
    setComposerText("")
    setAttachedImages([])
    setIsRunning(true)
    setRunStartedAtMs(startedAtMs)
    setWaitingPhase("connecting")
    setWaitingDetail(
      effectiveImages.length > 0
        ? `已捕获 ${effectiveImages.length} 张影像帧，正在连接 ${formatActiveAgentEngineBadge(agentSettings)}…`
        : `正在连接 ${formatActiveAgentEngineBadge(agentSettings)}…`,
    )
    if (agentSettings.agentPresenceEffects) {
      onPresenceChange?.({
        active: true,
        phase: "perceive",
        headline: "正在读取实时空间与图像上下文",
        sublabel: "ui_get_platform_state",
        highlightRect: null,
        highlightLabel: null,
      })
    }

    const patchLiveTurn = (patch: Partial<AgentChatTurn>) => {
      updateSessionByScopeAndId(turnScopeKey, turnUiSessionId, (s) => ({
        ...s,
        turns: s.turns.map((t) =>
          t.id === assistantTurnId ? { ...t, ...patch } : t,
        ),
      }))
    }

    const executedSteps: WorkProcessStep[] = [...initialSteps]
    let replyText = ""
    let thinkingText = ""
    let liveJob: AgentLiveJobState | undefined
    let approval: AgentApprovalPayload | undefined
    let artifact: AgentArtifactPayload | undefined
    const createdOpenArtifacts: VerifiedOpenArtifactReceipt[] = []
    let providerUsage: { promptTokens: number; completionTokens: number; cacheReadTokens?: number } | null = null
    let measuredTtftMs: number | undefined
    let measuredTps: number | undefined
    let resolvedModelName = agentSettings.modelId
    let abortedMidStream = false
    let llmErrorMessage: string | null = null

    const oaStatusNow = openArtifactStatusRef.current
    const openArtifactToolsActive = Boolean(
      connection &&
        oaStatusNow?.config.enabled &&
        (oaStatusNow.daemonState === "connected" || oaStatusNow.runtimeAvailable),
    )

    const shouldInvokeServerLlm =
      connection !== undefined &&
      ((agentSettings.mode === "local-cli" && Boolean(agentSettings.localProviderId)) ||
        agentSettings.mode === "byok" ||
        agentSettings.mode === "mock")

    if (shouldInvokeServerLlm && connection) {
      const ctrl = new AbortController()
      abortRef.current = ctrl
      const effectiveEgressPolicy =
        egressPolicy ?? DEFAULT_STUDIO_SIDEBAR_EGRESS_POLICY
      const effectiveSystemPrompt = [
        SYSTEM_PROMPT_TEXT.replace(
          "Medical Spatial Studio",
          studioBranding.productName,
        ),
        ...(openArtifactToolsActive ? [OPEN_ARTIFACT_SYSTEM_PROMPT_GUIDANCE] : []),
        `当前实时 PlatformViewContext:\n${JSON.stringify(viewContextRef.current)}`,
        ...(humanDeltaCtx.summaryText ? [humanDeltaCtx.summaryText] : []),
        ...(activeSession.compactedSummary ? [activeSession.compactedSummary] : []),
      ].join("\n\n")

      if (openArtifactToolsActive) {
        void attachOpenArtifactSession(
          connection,
          turnUiSessionId,
          activeSession.title,
          "running",
          { fetchImpl },
        )
      }

      let runtimeStorage = runtimeStorageBySessionRef.current.get(turnUiSessionId)
      if (!runtimeStorage) {
        runtimeStorage = new StudioAgentSessionStorage({
          browserStorageKey: `ms-studio-agent-runtime:v1:${encodeURIComponent(`${turnScopeKey}:${turnUiSessionId}`)}`,
        })
        runtimeStorageBySessionRef.current.set(turnUiSessionId, runtimeStorage)
      }
      const existingRuntimeSessionId =
        runtimeSessionIdByUiSessionRef.current.get(turnUiSessionId) ?? null

      const capturedToolImages: AgentChatImageAttachment[] = []
      const consumeCapturedToolImages = (): readonly AgentChatImageAttachment[] =>
        capturedToolImages.splice(0, capturedToolImages.length)

      const executeSidebarTool = async (
        fnName: string,
        parsedArgs: Record<string, unknown>,
        toolCallId: string,
      ): Promise<{ readonly output: unknown; readonly observationSummary: string }> => {
        if (ctrl.signal.aborted || runTokenRef.current !== turnToken) {
          const abortErr = new Error("Aborted")
          abortErr.name = "AbortError"
          throw abortErr
        }
        const tCall = performance.now()
        if (runTokenRef.current === turnToken) {
          setWaitingPhase("tools")
          setWaitingDetail(
            typeof parsedArgs.reason === "string" && parsedArgs.reason.trim()
              ? parsedArgs.reason.trim()
              : `正在执行 ${fnName}…`,
          )
        }

        if (fnName === "ui_snapshot") {
          const snap = activeUiSdkAgent.snapshot({ includeOffPage: false })
          executedSteps.push({
            id: `st-uisnap-${toolCallId}`,
            tool: fnName,
            domain: "ui-bridge",
            ok: true,
            summary: `已通过 UI SDK 获取 ${snap.length} 个可交互组件快照`,
            durationMs: Math.max(4, Math.round(performance.now() - tCall)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          return {
            output: { ok: true, components: snap },
            observationSummary: `ui_snapshot(${snap.length} components)`,
          }
        }

        if (fnName === "ui_query") {
          const res = await activeUiSdkAgent.query({
            ...(typeof parsedArgs.text === "string" ? { text: parsedArgs.text } : {}),
            ...(typeof parsedArgs.within === "string" ? { within: parsedArgs.within } : {}),
            ...(typeof parsedArgs.kind === "string" ? { kind: parsedArgs.kind } : {}),
            ...(typeof parsedArgs.closed === "boolean" ? { closed: parsedArgs.closed } : {}),
            ...(typeof parsedArgs.from === "number" ? { from: parsedArgs.from } : {}),
          })
          const ok = !("error" in res)
          executedSteps.push({
            id: `st-uiquery-${toolCallId}`,
            tool: fnName,
            domain: "ui-bridge",
            ok,
            summary: ok ? `UI SDK 查询命中 ${res.length} 个组件` : res.error,
            durationMs: Math.max(4, Math.round(performance.now() - tCall)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          return {
            output: ok ? { ok: true, components: res } : { ok: false, error: res.error },
            observationSummary: ok ? `ui_query(${res.length})` : res.error,
          }
        }

        if (fnName === "ui_act") {
          const rawSteps = Array.isArray(parsedArgs.steps) ? parsedArgs.steps : []
          const actRes = await activeUiSdkAgent.act(
            { steps: rawSteps as never },
            { signal: ctrl.signal },
          )
          executedSteps.push({
            id: `st-uiact-${toolCallId}`,
            tool: fnName,
            domain: "ui-bridge",
            ok: actRes.ok,
            summary: actRes.ok
              ? `已通过 UI SDK 执行 ${actRes.steps.length} 步控件操作`
              : actRes.error?.message ?? "UI SDK 操作被拒绝",
            durationMs: Math.max(6, Math.round(performance.now() - tCall)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          return {
            output: actRes,
            observationSummary: actRes.ok
              ? `ui_act(${actRes.steps.length} steps)`
              : actRes.error?.message ?? "ui_act denied",
          }
        }

        if (fnName === "ui_click_control") {
          const clickRes = await activeUiSdkAgent.clickControlStructured(
            {
              ...(typeof parsedArgs.ref === "string" ? { ref: parsedArgs.ref } : {}),
              ...(typeof parsedArgs.testId === "string" ? { testId: parsedArgs.testId } : {}),
              ...(typeof parsedArgs.labelQuery === "string"
                ? { labelQuery: parsedArgs.labelQuery }
                : {}),
            },
            { signal: ctrl.signal },
          )
          if (runTokenRef.current === turnToken) {
            flashHighlight(clickRes, `正在执行 ${fnName}`, fnName)
          }
          executedSteps.push({
            id: `st-uiclick-${toolCallId}`,
            tool: fnName,
            domain: "ui-bridge",
            ok: clickRes.ok,
            summary: clickRes.summary,
            durationMs: Math.max(6, Math.round(performance.now() - tCall)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          return {
            output: { ok: clickRes.ok, summary: clickRes.summary },
            observationSummary: clickRes.summary,
          }
        }

        if (fnName === "vision_inspect_slice" || fnName === "ui_capture_current_slice") {
          const tVis = performance.now()
          const inspectRes = onInspectSlice
            ? await onInspectSlice({
                ...(parsedArgs.plane === "axial" ||
                parsedArgs.plane === "coronal" ||
                parsedArgs.plane === "sagittal"
                  ? { plane: parsedArgs.plane }
                  : {}),
                ...(typeof parsedArgs.sliceIndex === "number"
                  ? { sliceIndex: parsedArgs.sliceIndex }
                  : {}),
                ...(parsedArgs.windowPreset === "abdomen" ||
                parsedArgs.windowPreset === "liver" ||
                parsedArgs.windowPreset === "lung" ||
                parsedArgs.windowPreset === "bone" ||
                parsedArgs.windowPreset === "current"
                  ? { windowPreset: parsedArgs.windowPreset }
                  : {}),
                ...(typeof parsedArgs.windowWidth === "number"
                  ? { windowWidth: parsedArgs.windowWidth }
                  : {}),
                ...(typeof parsedArgs.windowLevel === "number"
                  ? { windowLevel: parsedArgs.windowLevel }
                  : {}),
                ...(typeof parsedArgs.showOverlay === "boolean"
                  ? { showOverlay: parsedArgs.showOverlay }
                  : {}),
              })
            : (() => {
                const snap = onCaptureViewport()
                if (!snap || !viewContextRef.current.study) return null
                return {
                  dataUrl: snap,
                  plane: viewContextRef.current.study.activePlane,
                  sliceIndex: viewContextRef.current.study.sliceIndex,
                  sliceCount: viewContextRef.current.study.sliceCount,
                  windowWidth: viewContextRef.current.study.windowWidth,
                  windowLevel: viewContextRef.current.study.windowLevel,
                  crosshairLPS: [0, 0, 0] as const,
                  huAtCrosshair: null,
                  caption: buildCurrentSliceLabel(),
                }
              })()

          if (inspectRes) {
            capturedToolImages.push({
              dataUrl: inspectRes.dataUrl,
              label: inspectRes.caption,
            })
            const thumb: InspectedThumbnailItem = {
              dataUrl: inspectRes.dataUrl,
              caption: inspectRes.caption,
              plane: inspectRes.plane,
              sliceIndex: inspectRes.sliceIndex,
              windowWidth: inspectRes.windowWidth,
              windowLevel: inspectRes.windowLevel,
            }
            executedSteps.push({
              id: `st-vis-${toolCallId}`,
              tool: fnName,
              domain: "vision",
              ok: true,
              summary: `已自主查看 ${inspectRes.caption}`,
              durationMs: Math.max(18, Math.round(performance.now() - tVis)),
              thumbnails: [thumb],
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return {
              output: {
                ok: true,
                caption: inspectRes.caption,
                plane: inspectRes.plane,
                sliceIndex: inspectRes.sliceIndex,
                sliceCount: inspectRes.sliceCount,
                windowWidth: inspectRes.windowWidth,
                windowLevel: inspectRes.windowLevel,
                crosshairLPS: inspectRes.crosshairLPS,
                huAtCrosshair: inspectRes.huAtCrosshair,
                imageAttachedInNextMessage: true,
              },
              observationSummary: `已自主查看 ${inspectRes.caption}`,
            }
          }
          const errSummary = "当前尚未打开 CT 阅片检查，请先调用 ui_open_study 打开病例。"
          executedSteps.push({
            id: `st-vis-${toolCallId}`,
            tool: fnName,
            domain: "vision",
            ok: false,
            summary: errSummary,
            durationMs: Math.max(10, Math.round(performance.now() - tVis)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          return {
            output: { ok: false, error: errSummary },
            observationSummary: errSummary,
          }
        }

        if (fnName === "vision_inspect_multislice") {
          const tVis = performance.now()
          const rawIndices = Array.isArray(parsedArgs.sliceIndices)
            ? parsedArgs.sliceIndices
                .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
                .slice(0, 5)
            : []
          const frames =
            onInspectMultiSlice && rawIndices.length > 0
              ? await onInspectMultiSlice({
                  ...(parsedArgs.plane === "axial" ||
                  parsedArgs.plane === "coronal" ||
                  parsedArgs.plane === "sagittal"
                    ? { plane: parsedArgs.plane }
                    : {}),
                  sliceIndices: rawIndices,
                  ...(parsedArgs.windowPreset === "abdomen" ||
                  parsedArgs.windowPreset === "liver" ||
                  parsedArgs.windowPreset === "lung" ||
                  parsedArgs.windowPreset === "bone" ||
                  parsedArgs.windowPreset === "current"
                    ? { windowPreset: parsedArgs.windowPreset }
                    : {}),
                  ...(typeof parsedArgs.showOverlay === "boolean"
                    ? { showOverlay: parsedArgs.showOverlay }
                    : {}),
                })
              : []
          if (frames.length > 0) {
            for (const fr of frames) {
              capturedToolImages.push({ dataUrl: fr.dataUrl, label: fr.caption })
            }
            const thumbs: InspectedThumbnailItem[] = frames.map((fr) => ({
              dataUrl: fr.dataUrl,
              caption: fr.caption,
              plane: fr.plane,
              sliceIndex: fr.sliceIndex,
              windowWidth: fr.windowWidth,
              windowLevel: fr.windowLevel,
            }))
            const first = frames[0]!
            const last = frames[frames.length - 1]!
            const summary = `已自主连续查看 ${frames.length} 帧（第 ${Math.min(first.sliceIndex, last.sliceIndex) + 1}–${Math.max(first.sliceIndex, last.sliceIndex) + 1} 层 · W/L ${first.windowWidth}/${first.windowLevel}）`
            executedSteps.push({
              id: `st-mvis-${toolCallId}`,
              tool: fnName,
              domain: "vision",
              ok: true,
              summary,
              durationMs: Math.max(40, Math.round(performance.now() - tVis)),
              thumbnails: thumbs,
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return {
              output: {
                ok: true,
                frameCount: frames.length,
                frames: frames.map((f) => ({
                  plane: f.plane,
                  sliceIndex: f.sliceIndex,
                  windowWidth: f.windowWidth,
                  windowLevel: f.windowLevel,
                  caption: f.caption,
                })),
                imagesAttachedInNextMessage: true,
              },
              observationSummary: summary,
            }
          }
          executedSteps.push({
            id: `st-mvis-${toolCallId}`,
            tool: fnName,
            domain: "vision",
            ok: false,
            summary: "无法执行多帧扫层（当前不在阅片视图或层号为空）",
            durationMs: Math.max(10, Math.round(performance.now() - tVis)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          return {
            output: { ok: false, error: "Not in study view or empty sliceIndices" },
            observationSummary: "multislice unavailable",
          }
        }

        if (fnName === "ai_list_local_models") {
          const tMod = performance.now()
          try {
            const wsId = turnOriginViewContext.workspaceId || connection.workspaceId
            let dataPayload: unknown = null
            let ok = false
            let errMsg: string | undefined
            if (wsId) {
              try {
                const sdk = createStudioClient({ ...connection, workspaceId: wsId }, fetchImpl)
                const listed = await sdk.ai.listModels({ workspaceId: wsId, includeDisabled: true })
                dataPayload = listed
                ok = true
                const nextMap: Record<string, string> = {}
                for (const m of listed.models) {
                  nextMap[m.id] = m.displayName || m.label
                }
                localModelDisplayNamesRef.current = nextMap
              } catch (coreErr) {
                if (ctrl.signal.aborted || runTokenRef.current !== turnToken) {
                  throw coreErr
                }
                errMsg = safeSidebarErrorMessage(coreErr, "本机 AI 模型服务未启用")
              }
            }
            if (!ok) {
              const base = connection.baseUrl.replace(/\/+$/, "")
              const res = await (fetchImpl ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args)))(`${base}/v1/cases/models`, {
                headers: buildCoreHeaders(),
                signal: ctrl.signal,
              })
              const body = (await res.json().catch(() => ({}))) as {
                ok?: boolean
                data?: { models?: Array<{ id?: string; displayName?: string; label?: string }> }
                error?: { message?: string }
              }
              ok = res.ok && body.ok === true
              dataPayload = body.data
              if (ok && Array.isArray(body.data?.models)) {
                const nextMap: Record<string, string> = {}
                for (const m of body.data.models) {
                  if (m.id && (m.displayName || m.label)) {
                    nextMap[m.id] = m.displayName || m.label!
                  }
                }
                localModelDisplayNamesRef.current = nextMap
              }
              errMsg = body.error?.message
                ? safeSidebarErrorMessage(body.error.message, errMsg || "本机 AI 模型服务未启用")
                : errMsg || "本机 AI 模型服务未启用"
            }
            const summary = ok
              ? "已查询 Core AI 分割模型与复合权重状态"
              : errMsg || "本机 AI 模型服务未启用"
            executedSteps.push({
              id: `st-mod-${toolCallId}`,
              tool: fnName,
              domain: "core-read",
              ok,
              summary,
              durationMs: Math.max(12, Math.round(performance.now() - tMod)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return {
              output: ok
                ? { ok: true, data: dataPayload }
                : { ok: false, error: errMsg || "本机 AI 模型服务未启用" },
              observationSummary: summary,
            }
          } catch (err) {
            if (ctrl.signal.aborted || runTokenRef.current !== turnToken) {
              throw err
            }
            const msg = safeSidebarErrorMessage(err, "查询本地 AI 模型失败")
            executedSteps.push({
              id: `st-mod-${toolCallId}`,
              tool: fnName,
              domain: "core-read",
              ok: false,
              summary: `查询本地 AI 模型失败：${msg}`,
              durationMs: Math.max(12, Math.round(performance.now() - tMod)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        if (fnName === "ai_download_model_weights") {
          const tDl = performance.now()
          const modelArg =
            typeof parsedArgs.modelId === "string" && parsedArgs.modelId.trim()
              ? parsedArgs.modelId.trim()
              : "liver_vessels"
          const wsId = turnOriginViewContext.workspaceId || connection.workspaceId
          const startedJobMs = Date.now()
          try {
            if (!wsId) {
              throw new Error("缺少当前工作空间 workspaceId")
            }
            if (runTokenRef.current === turnToken) {
              setWaitingPhase("tools")
              setWaitingDetail(`正在通过 Core 准备模型「${modelArg}」预训练权重…`)
            }
            liveJob = {
              kind: "download-model",
              title: `权重准备 · ${modelArg}`,
              status: "queued",
              progress: 5,
              phase: "weights",
              message: `正在提交 Core ai.prepareWeights (${modelArg})…`,
              logs: [],
              startedAtMs: startedJobMs,
            }
            patchLiveTurn({ liveJob })

            const sdk = createStudioClient({ ...connection, workspaceId: wsId }, fetchImpl)
            const handle = await sdk.ai.prepareWeights(
              { modelId: modelArg, verifyOnly: false },
              { workspaceId: wsId },
            )
            const outcome = await subscribeCoreAiJob({
              jobId: handle.jobId,
              workspaceId: wsId,
              kind: "download-model",
              title: `权重准备 · ${modelArg}`,
              startedAtMs: startedJobMs,
              signal: ctrl.signal,
              onUpdate: (st) => {
                liveJob = st
                if (runTokenRef.current === turnToken) {
                  setWaitingDetail(st.message)
                }
                patchLiveTurn({ liveJob: st })
              },
            })
            const ok = outcome.status === "succeeded"
            const summary = ok
              ? `模型「${modelArg}」权重已 SHA-256 校验就绪`
              : safeSidebarErrorMessage(outcome.error || outcome.message, "权重准备失败")
            executedSteps.push({
              id: `st-dl-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok,
              summary,
              durationMs: Math.round(performance.now() - tDl),
            })
            patchLiveTurn({ workSteps: [...executedSteps], liveJob })
            return {
              output: {
                ok,
                modelId: modelArg,
                status: outcome.status,
                message: safeSidebarErrorMessage(outcome.message, summary),
                result: outcome.result,
              },
              observationSummary: summary,
            }
          } catch (err) {
            if (ctrl.signal.aborted || runTokenRef.current !== turnToken) {
              throw err
            }
            const msg = safeSidebarErrorMessage(err, "权重准备失败")
            liveJob = {
              kind: "download-model",
              title: `权重准备 · ${modelArg}`,
              status: "failed",
              progress: 0,
              phase: "error",
              message: msg,
              logs: [],
              startedAtMs: startedJobMs,
            }
            executedSteps.push({
              id: `st-dl-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: false,
              summary: `权重准备失败：${msg}`,
              durationMs: Math.round(performance.now() - tDl),
            })
            patchLiveTurn({ workSteps: [...executedSteps], liveJob })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        if (fnName === "ai_run_local_segmentation") {
          const rawModel =
            typeof parsedArgs.modelId === "string" && parsedArgs.modelId.trim()
              ? parsedArgs.modelId.trim()
              : "liver_vessels"
          const backend =
            parsedArgs.backend === "heuristic-smoke" ||
            parsedArgs.backend === "http" ||
            parsedArgs.backend === "totalsegmentator"
              ? parsedArgs.backend
              : undefined
          const device =
            parsedArgs.device === "gpu" ||
            parsedArgs.device === "cpu" ||
            parsedArgs.device === "auto"
              ? parsedArgs.device
              : "auto"
          const autoReconstruct3d =
            typeof parsedArgs.autoReconstruct3d === "boolean"
              ? parsedArgs.autoReconstruct3d
              : true

          if (!turnOriginViewContext.study) {
            const errText = "当前尚未打开任何 CT 检查，请先调用 ui_open_study 打开目标病例再执行分割。"
            executedSteps.push({
              id: `st-seg-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: false,
              summary: errText,
              durationMs: Math.round(performance.now() - tCall),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: false, error: errText }, observationSummary: errText }
          }

          const tSeg = performance.now()
          const wsId = turnOriginViewContext.workspaceId || connection.workspaceId
          const projectId = turnOriginProjectId
          const volumeId = turnOriginVolumeId
          const volumeRevision = turnOriginVolumeRevision
          const startedJobMs = Date.now()
          try {
            if (!wsId || !projectId || !volumeId) {
              throw new Error("缺少当前检查的 workspaceId、projectId 或 volumeId")
            }
            const modelDisplay = localModelDisplayNamesRef.current[rawModel] || rawModel
            const jobTitle = `自主 Core AI 分割 · ${modelDisplay}`
            liveJob = {
              kind: "segment",
              title: jobTitle,
              status: "queued",
              progress: 5,
              phase: "preparing",
              message: `正在提交 Core ai.runSegmentation (${modelDisplay})…`,
              logs: [],
              startedAtMs: startedJobMs,
            }
            if (runTokenRef.current === turnToken) {
              setWaitingPhase("tools")
              setWaitingDetail(liveJob.message)
            }
            patchLiveTurn({ liveJob })

            const sdk = createStudioClient({ ...connection, workspaceId: wsId }, fetchImpl)
            const handle = await sdk.ai.runSegmentation(
              {
                volume: { id: volumeId, revision: volumeRevision },
                modelId: rawModel,
                ...(backend ? { backend } : {}),
                device,
                fallbackToCpu: true,
                resultMode: "derived-segmentation-set",
                autoReconstruct3d,
              },
              { workspaceId: wsId, projectId },
            )
            const outcome = await subscribeCoreAiJob({
              jobId: handle.jobId,
              workspaceId: wsId,
              projectId,
              kind: "segment",
              title: jobTitle,
              startedAtMs: startedJobMs,
              signal: ctrl.signal,
              onUpdate: (st) => {
                liveJob = st
                if (runTokenRef.current === turnToken) {
                  setWaitingDetail(st.message)
                }
                patchLiveTurn({ liveJob: st })
              },
            })
            const ok = outcome.status === "succeeded"
            const parsedOut =
              ok && outcome.result
                ? AiRunSegmentationOutputSchema.safeParse(outcome.result)
                : null
            if (ok) {
              await onStudyMutated?.()
              await new Promise((r) => window.setTimeout(r, 300))
            }
            const updatedStudy =
              viewContextRef.current.study?.projectId === projectId &&
              viewContextRef.current.study?.volumeId === volumeId
                ? viewContextRef.current.study
                : turnOriginViewContext.study
            const summary = ok
              ? `已完成「${parsedOut?.success ? parsedOut.data.displayName : rawModel}」Core AI 分割 (${parsedOut?.success ? parsedOut.data.predictionStatus : "ok"})`
              : safeSidebarErrorMessage(outcome.error || outcome.message, "AI 分割执行失败")
            executedSteps.push({
              id: `st-seg-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok,
              summary,
              durationMs: Math.round(performance.now() - tSeg),
            })
            patchLiveTurn({ workSteps: [...executedSteps], liveJob })
            return {
              output: {
                ok,
                status: outcome.status,
                message: safeSidebarErrorMessage(outcome.message, summary),
                result: parsedOut?.success ? parsedOut.data : outcome.result,
                updatedActiveStudy: updatedStudy
                  ? {
                      segmentationRefLabel: updatedStudy.segmentationRefLabel,
                      segmentCount: updatedStudy.segments.length,
                      segments: updatedStudy.segments.map((s) => ({
                        segmentId: s.segmentId,
                        label: s.label,
                        voxelCount: s.voxelCount,
                        volumeMl: Number(s.volumeMl.toFixed(2)),
                      })),
                      loadedMeshCount: updatedStudy.loadedMeshCount,
                    }
                  : null,
              },
              observationSummary: summary,
            }
          } catch (err) {
            if (ctrl.signal.aborted || runTokenRef.current !== turnToken) {
              throw err
            }
            const msg = safeSidebarErrorMessage(err, "AI 分割执行失败")
            liveJob = {
              kind: "segment",
              title: `自主 Core AI 分割 · ${rawModel}`,
              status: "failed",
              progress: 0,
              phase: "error",
              message: msg,
              logs: [],
              startedAtMs: startedJobMs,
            }
            executedSteps.push({
              id: `st-seg-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: false,
              summary: `AI 分割执行失败：${msg}`,
              durationMs: Math.round(performance.now() - tSeg),
            })
            patchLiveTurn({ workSteps: [...executedSteps], liveJob })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        const translated = translateToolCallToCommands(fnName, parsedArgs, turnOriginViewContext)

        if (translated.cmds.length > 0) {
          const results: StudioUiCommandExecutionResult[] = []
          for (const cmd of translated.cmds) {
            if (ctrl.signal.aborted || runTokenRef.current !== turnToken) {
              const abortErr = new Error("Aborted")
              abortErr.name = "AbortError"
              throw abortErr
            }
            const res = onDispatchCommand(cmd)
            results.push(res)
            if (runTokenRef.current === turnToken) {
              flashHighlight(res, `正在执行 ${fnName}`, fnName)
            }
          }
          const allOk = results.every((r) => r.ok)
          const combinedSummary = results.map((r) => r.summary).join("；")
          executedSteps.push({
            id: `st-tc-${toolCallId}`,
            tool: fnName,
            domain: fnName.startsWith("core_") ? "core-read" : "ui-bridge",
            ok: allOk,
            summary: combinedSummary,
            durationMs: 32,
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          await new Promise((r) => window.setTimeout(r, fnName === "ui_open_study" ? 420 : 120))
          const freshStudy = viewContextRef.current.study
          return {
            output: {
              ok: allOk,
              summary: combinedSummary,
              ...(fnName === "ui_open_study" || fnName === "ui_select_segmentation"
                ? {
                    activeStudy: freshStudy
                      ? {
                          name: freshStudy.name,
                          projectId: freshStudy.projectId,
                          volumeRefLabel: freshStudy.volumeRefLabel,
                          segmentationRefLabel: freshStudy.segmentationRefLabel,
                          sliceIndex: freshStudy.sliceIndex,
                          sliceCount: freshStudy.sliceCount,
                          segmentCount: freshStudy.segments.length,
                        }
                      : null,
                  }
                : {}),
            },
            observationSummary: combinedSummary,
          }
        }

        if (
          fnName === "Artifact" ||
          fnName === "ArtifactData" ||
          fnName === "ArtifactComments"
        ) {
          try {
            const oaRes = await callOpenArtifactTool(
              connection,
              {
                toolName: fnName,
                args: parsedArgs,
                sessionId: turnUiSessionId,
                sessionTitle: activeSession.title,
              },
              { fetchImpl, signal: ctrl.signal },
            )
            const receipt =
              oaRes.receipt ?? parseVerifiedOpenArtifactReceipt(oaRes.text)
            if (receipt) {
              const existingIdx = createdOpenArtifacts.findIndex(
                (item) => item.artifactId === receipt.artifactId,
              )
              if (existingIdx >= 0) {
                createdOpenArtifacts[existingIdx] = receipt
              } else {
                createdOpenArtifacts.push(receipt)
              }
              patchLiveTurn({ openArtifacts: [...createdOpenArtifacts] })
              if (receipt.viewUrl) {
                const knownOrigins =
                  openArtifactStatusRef.current?.embedOrigins ?? []
                const viewOrigin = (() => {
                  try {
                    return new URL(receipt.viewUrl).origin
                  } catch {
                    return null
                  }
                })()
                const mergedOrigins = viewOrigin && !knownOrigins.includes(viewOrigin)
                  ? [...knownOrigins, viewOrigin]
                  : knownOrigins
                onOpenArtifactRef.current?.(
                  {
                    artifactId: receipt.artifactId,
                    url: receipt.url,
                    viewUrl: receipt.viewUrl,
                    title: receipt.title,
                    artifactType: receipt.artifactType,
                  },
                  mergedOrigins,
                )
              }
            }
            const summary = receipt
              ? `Open Artifacts · ${receipt.title} (${formatOpenArtifactTypeLabel(receipt.artifactType)})`
              : `${fnName}(${typeof parsedArgs.action === "string" ? parsedArgs.action : "call"}) 已完成`
            executedSteps.push({
              id: `st-oa-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: oaRes.ok,
              summary,
              durationMs: Math.max(12, Math.round(performance.now() - tCall)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: oaRes.text, observationSummary: summary }
          } catch (err) {
            const msg = safeSidebarErrorMessage(err, `调用 ${fnName} 失败`)
            executedSteps.push({
              id: `st-oa-err-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: false,
              summary: msg,
              durationMs: Math.max(10, Math.round(performance.now() - tCall)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        if (fnName === "oa_list_files") {
          try {
            const targetPath = typeof parsedArgs.path === "string" ? parsedArgs.path : ""
            const entries = await listOpenArtifactFiles(
              connection,
              targetPath,
              turnUiSessionId,
              { fetchImpl },
            )
            const summary = `已列出 Open Artifacts 目录 (${entries.length} 项)`
            executedSteps.push({
              id: `st-oals-${toolCallId}`,
              tool: fnName,
              domain: "core-read",
              ok: true,
              summary,
              durationMs: Math.max(8, Math.round(performance.now() - tCall)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: true, entries }, observationSummary: summary }
          } catch (err) {
            const msg = safeSidebarErrorMessage(err, "列出产物文件失败")
            executedSteps.push({
              id: `st-oals-err-${toolCallId}`,
              tool: fnName,
              domain: "core-read",
              ok: false,
              summary: msg,
              durationMs: 8,
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        if (fnName === "oa_read_file") {
          try {
            const targetPath = typeof parsedArgs.path === "string" ? parsedArgs.path : ""
            const file = await readOpenArtifactFile(
              connection,
              targetPath,
              turnUiSessionId,
              { fetchImpl },
            )
            const summary = `已读取产物文件 (${file.bytes} B)`
            executedSteps.push({
              id: `st-oard-${toolCallId}`,
              tool: fnName,
              domain: "core-read",
              ok: true,
              summary,
              durationMs: Math.max(8, Math.round(performance.now() - tCall)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: file.content, observationSummary: summary }
          } catch (err) {
            const msg = safeSidebarErrorMessage(err, "读取产物文件失败")
            executedSteps.push({
              id: `st-oard-err-${toolCallId}`,
              tool: fnName,
              domain: "core-read",
              ok: false,
              summary: msg,
              durationMs: 8,
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        if (fnName === "oa_write_file") {
          try {
            const targetPath = typeof parsedArgs.path === "string" ? parsedArgs.path : ""
            const content = typeof parsedArgs.content === "string" ? parsedArgs.content : ""
            const written = await writeOpenArtifactFile(
              connection,
              targetPath,
              content,
              turnUiSessionId,
              { fetchImpl },
            )
            const summary = `已写入产物文件 (${written.bytes} B${written.notifiedDaemon ? " · 已热刷新" : ""})`
            executedSteps.push({
              id: `st-oawr-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: true,
              summary,
              durationMs: Math.max(8, Math.round(performance.now() - tCall)),
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: true, ...written }, observationSummary: summary }
          } catch (err) {
            const msg = safeSidebarErrorMessage(err, "写入产物文件失败")
            executedSteps.push({
              id: `st-oawr-err-${toolCallId}`,
              tool: fnName,
              domain: "compute",
              ok: false,
              summary: msg,
              durationMs: 8,
            })
            patchLiveTurn({ workSteps: [...executedSteps] })
            return { output: { ok: false, error: msg }, observationSummary: msg }
          }
        }

        const errMsg = `工具 ${fnName} 未匹配有效参数或不可用（收到参数：${JSON.stringify(parsedArgs)}）`
        executedSteps.push({
          id: `st-tc-err-${toolCallId}`,
          tool: fnName,
          domain: "ui-bridge",
          ok: false,
          summary: errMsg,
          durationMs: 8,
        })
        patchLiveTurn({ workSteps: [...executedSteps] })
        return { output: { ok: false, error: errMsg }, observationSummary: errMsg }
      }

      const requiresToolApproval = (toolName: string): boolean => {
        if (toolName === "ai_install_local_runtime") return true
        if (toolName === "ai_run_local_segmentation") {
          return agentSettings.approvals.runUvScript !== "auto"
        }
        if (toolName === "core_reconstruct_3d") {
          return agentSettings.approvals.reconstruct3d !== "auto"
        }
        if (toolName === "core_create_draft") {
          return agentSettings.approvals.createDraft !== "auto"
        }
        return false
      }

      const runtimeTools: HostToolDefinition[] = [
        ...STUDIO_PLATFORM_TOOL_DEFINITIONS.map((tool): HostToolDefinition => ({
          name: tool.name,
          description: tool.description,
          sideEffectKind: tool.domain === "core-compute" ? "write" : "read",
          requiresHumanApproval: requiresToolApproval(tool.name),
          idempotent: tool.domain !== "core-compute",
          parameters: tool.parameters as unknown as HostToolDefinition["parameters"],
          actionKind: tool.domain === "ui-bridge" ? "ui" : tool.domain === "core-compute" ? "compute" : "read",
          execute: async (args, ctx) => executeSidebarTool(tool.name, args, ctx.toolCallId),
        })),
        ...activeUiSdkAgent.tools.map((sdkTool): HostToolDefinition => ({
          name: `ui_${sdkTool.name}`,
          description: sdkTool.description,
          sideEffectKind: "read",
          requiresHumanApproval: false,
          idempotent: sdkTool.name !== "act",
          parameters: sdkTool.inputSchema as unknown as HostToolDefinition["parameters"],
          actionKind: "ui",
          execute: async (args, ctx) =>
            executeSidebarTool(`ui_${sdkTool.name}`, args, ctx.toolCallId),
        })),
        ...(openArtifactToolsActive
          ? ([
              {
                name: "Artifact",
                description:
                  "Open Artifacts 核心工具：支持 quickstart / list / publish / read / open / history / call 创建并更新 slides、sheets、docs、data、whiteboard、design、motion、page 等富编辑器作品。",
                sideEffectKind: "write",
                requiresHumanApproval: false,
                idempotent: false,
                parameters: {
                  type: "object",
                  properties: {
                    action: {
                      type: "string",
                      enum: ["quickstart", "list", "publish", "read", "history", "open", "call", "delete"],
                    },
                    intent: { type: "string" },
                    type: { type: "string" },
                    title: { type: "string" },
                    url: { type: "string" },
                    files: { type: "object" },
                    path: { type: "string" },
                    query: { type: "string" },
                    name: { type: "string" },
                    args: { type: "object" },
                  },
                },
                actionKind: "compute",
                execute: async (args, ctx) =>
                  executeSidebarTool("Artifact", args, ctx.toolCallId),
              },
              {
                name: "ArtifactData",
                description:
                  "读写 Open Artifacts 结构化数据表（get / list / query / set / update / delete / str_replace / batch）。",
                sideEffectKind: "write",
                requiresHumanApproval: false,
                idempotent: false,
                parameters: {
                  type: "object",
                  properties: {
                    action: { type: "string" },
                    url: { type: "string" },
                    path: { type: "string" },
                    value: {},
                  },
                },
                actionKind: "compute",
                execute: async (args, ctx) =>
                  executeSidebarTool("ArtifactData", args, ctx.toolCallId),
              },
              {
                name: "ArtifactComments",
                description:
                  "读取、回复或解决 Open Artifacts 作品上的页边评论与批注（read / reply / resolve / reopen）。",
                sideEffectKind: "write",
                requiresHumanApproval: false,
                idempotent: false,
                parameters: {
                  type: "object",
                  properties: {
                    action: { type: "string", enum: ["read", "reply", "resolve", "reopen"] },
                    url: { type: "string" },
                    thread_id: { type: "string" },
                    text: { type: "string" },
                  },
                },
                actionKind: "compute",
                execute: async (args, ctx) =>
                  executeSidebarTool("ArtifactComments", args, ctx.toolCallId),
              },
              {
                name: "oa_list_files",
                description:
                  "列出指定 Open Artifacts 产物 <root> 目录或类型规范目录中的文件列表（严格路径监禁）。",
                sideEffectKind: "read",
                requiresHumanApproval: false,
                idempotent: true,
                parameters: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
                actionKind: "read",
                execute: async (args, ctx) =>
                  executeSidebarTool("oa_list_files", args, ctx.toolCallId),
              },
              {
                name: "oa_read_file",
                description:
                  "读取 Open Artifacts 产物 <root> 目录内的文件或类型规范 SKILL.md / reference/*.md。",
                sideEffectKind: "read",
                requiresHumanApproval: false,
                idempotent: true,
                parameters: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
                actionKind: "read",
                execute: async (args, ctx) =>
                  executeSidebarTool("oa_read_file", args, ctx.toolCallId),
              },
              {
                name: "oa_write_file",
                description:
                  "在已创建的 Open Artifacts 产物 <root> 目录内写入 UTF-8 文本文件（上限 1 MiB）并自动通知编辑器热刷新。",
                sideEffectKind: "write",
                requiresHumanApproval: false,
                idempotent: false,
                parameters: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    content: { type: "string" },
                  },
                  required: ["path", "content"],
                },
                actionKind: "compute",
                execute: async (args, ctx) =>
                  executeSidebarTool("oa_write_file", args, ctx.toolCallId),
              },
            ] satisfies HostToolDefinition[])
          : []),
      ]

      try {
        if (runTokenRef.current === turnToken) {
          setWaitingPhase("connecting")
          setWaitingDetail(`正在通过统一运行时连接 ${formatActiveAgentEngineBadge(agentSettings)}…`)
        }
        let effectiveLocalProviders = localProvidersRef.current
        if (
          agentSettings.mode === "local-cli" &&
          agentSettings.localProviderId &&
          !effectiveLocalProviders.some((p) => p.id === agentSettings.localProviderId)
        ) {
          effectiveLocalProviders = pendingCatalogPromiseRef.current
            ? await pendingCatalogPromiseRef.current
            : await refreshLocalProviders(false)
        }
        let roundText = ""
        const seedHistory = priorUiTurns
          .filter((t) => !t.streaming && t.text.trim().length > 0)
          .map((t) => ({ role: t.role, text: t.text }))
        const turnResult = await runStudioSidebarAgentTurn({
          connection,
          agentSettings,
          localProviders: effectiveLocalProviders,
          viewContext: turnOriginViewContext,
          egressPolicy: effectiveEgressPolicy,
          modelPixelAccessAuthorized: turnOriginPixelAccess,
          systemPrompt: effectiveSystemPrompt,
          promptText: effectivePrompt,
          initialImages: effectiveImages,
          consumeToolCapturedImages: consumeCapturedToolImages,
          tools: runtimeTools,
          storage: runtimeStorage,
          existingSessionId: existingRuntimeSessionId,
          seedHistory,
          seedCompactedSummary: priorCompactedSummary,
          maxToolRounds: 6,
          fetchImpl,
          signal: ctrl.signal,
          onRuntimeEvent,
          onStreamEvent: (evt) => {
            if (evt.type === "start") {
              roundText = ""
              if (evt.modelId) resolvedModelName = evt.modelId
              if (runTokenRef.current === turnToken) {
                setWaitingPhase("thinking")
                setWaitingDetail(null)
              }
            } else if (evt.type === "thinking_delta") {
              thinkingText += evt.delta
              if (runTokenRef.current === turnToken) {
                setWaitingPhase("thinking")
                setWaitingDetail(null)
              }
              patchLiveTurn({
                thinkingText,
                modelLabel: resolvedModelName,
              })
            } else if (evt.type === "text_delta") {
              if (measuredTtftMs === undefined) {
                measuredTtftMs = Math.max(1, Math.round(performance.now() - tStart))
              }
              roundText += evt.delta
              replyText = roundText
              if (runTokenRef.current === turnToken) {
                setWaitingPhase("streaming")
                setWaitingDetail(null)
              }
              patchLiveTurn({
                text: replyText,
                thinkingText,
                modelLabel: resolvedModelName,
              })
            }
          },
        })

        runtimeSessionIdByUiSessionRef.current.set(
          turnUiSessionId,
          turnResult.sessionId,
        )
        if (runTokenRef.current === turnToken) {
          setActiveRuntimeSessionId(turnResult.sessionId)
        }
        resolvedModelName = turnResult.receipt.modelId
        if (turnResult.receipt.usage) {
          providerUsage = {
            promptTokens: turnResult.receipt.usage.inputTokens,
            completionTokens: turnResult.receipt.usage.outputTokens,
          }
          const elapsedSec = Math.max(0.05, (performance.now() - tStart) / 1000)
          if (turnResult.receipt.usage.outputTokens > 0) {
            measuredTps = Number(
              (turnResult.receipt.usage.outputTokens / elapsedSec).toFixed(1),
            )
          }
        }
        if (
          turnResult.receipt.status === "awaiting_tool_approval" &&
          turnResult.pendingApproval
        ) {
          approval = buildApprovalPayloadFromRuntimeRecord(
            turnResult.pendingApproval,
            turnOriginViewContext,
          )
          executedSteps.push({
            id: `st-apr-${turnResult.pendingApproval.approvalId}`,
            tool: turnResult.pendingApproval.toolName,
            domain: "compute",
            ok: true,
            summary: "已暂停工具链并生成人工审批卡片，等待确认",
            durationMs: 6,
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          replyText =
            turnResult.receipt.assistantText ||
            roundText ||
            "已为你准备好受控执行方案，请在下方卡片中确认批准："
        } else {
          replyText = turnResult.receipt.assistantText || roundText || "已完成执行。"
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || ctrl.signal.aborted) {
          abortedMidStream = true
          replyText = replyText
            ? `${replyText}\n\n*(已手动停止生成)*`
            : "*(已手动停止生成)*"
        } else if (
          err instanceof AgentRuntimeError &&
          err.code === "EGRESS_DESTINATION_DENIED"
        ) {
          const safeMsg = safeSidebarErrorMessage(err, "外发策略已拒绝本次请求。")
          llmErrorMessage = safeMsg
          executedSteps.push({
            id: `st-egress-${Date.now()}`,
            tool: "egress.policy",
            domain: "llm",
            ok: false,
            summary: `外发策略拦截：${safeMsg}`,
            durationMs: 4,
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          replyText = [
            `### 隐私与外发策略已拒绝 (${err.code})`,
            "",
            `> ${safeMsg}`,
            "",
            "当前默认外发策略禁止在未经授权的情况下将医学 CT 影像像素外发。请核对视图协同中的像素读取授权或切换至本机回环模型。",
          ].join("\n")
        } else {
          const msg = safeSidebarErrorMessage(err, "上游模型服务请求失败")
          llmErrorMessage = msg
          executedSteps.push({
            id: `st-err-${Date.now()}`,
            tool: "llm.stream",
            domain: "llm",
            ok: false,
            summary: `模型调用失败：${msg}`,
            durationMs: 25,
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          replyText = [
            `### 模型调用失败（${formatActiveAgentEngineBadge(agentSettings)} · \`${agentSettings.modelId}\`）`,
            "",
            `> ${msg}`,
            "",
            "请检查该模型是否支持当前参数或工具调用，也可点击下方模型选择器切换其他本机模型后点击「重试」。",
          ].join("\n")
        }
      } finally {
        if (openArtifactToolsActive) {
          void setOpenArtifactSessionStatus(connection, turnUiSessionId, "idle", {
            fetchImpl,
          })
        }
        if (runTokenRef.current === turnToken && abortRef.current === ctrl) {
          abortRef.current = null
        }
      }
    }

    // Local Multi-Intent Platform Orchestrator (ONLY when user is explicitly in local-tools mode; never masks real LLM errors!)
    if (!abortedMidStream && !llmErrorMessage && !replyText && !approval) {
      const plan = planLocalPlatformActions(effectivePrompt, turnOriginViewContext)
      if (plan.commands.length > 0) {
        const summaries: string[] = []
        for (const item of plan.commands) {
          if (runTokenRef.current !== turnToken) {
            abortedMidStream = true
            break
          }
          setWaitingPhase("tools")
          setWaitingDetail(`正在操控界面：${item.tool}…`)
          const tOp = performance.now()
          const res: StudioUiCommandExecutionResult =
            item.cmd.type === "click-ui-control"
              ? await activeUiSdkAgent.clickControlStructured(item.cmd)
              : onDispatchCommand(item.cmd)
          if (runTokenRef.current === turnToken) {
            flashHighlight(res, res.summary, item.tool)
          }
          executedSteps.push({
            id: `st-loc-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
            tool: item.tool,
            domain: item.domain,
            ok: res.ok,
            summary: res.summary,
            durationMs: Math.max(12, Math.round(performance.now() - tOp)),
          })
          patchLiveTurn({ workSteps: [...executedSteps] })
          summaries.push(`- ${res.ok ? "✓" : "⚠"} ${res.summary}`)
          await new Promise<void>((resolve) => {
            timerRef.current = window.setTimeout(() => {
              timerRef.current = null
              resolve()
            }, 180)
          })
        }
        replyText = `已通过 UI Bridge 自动完成 **${plan.commands.length}** 项平台操作：\n\n${summaries.join("\n")}`
        thinkingText = `解析复合意图并按顺序派发 ${plan.commands.map((c) => c.tool).join(" → ")}，均已通过实时 DOM / Studio 状态回执校验。`
      }

      if (plan.approval) {
        const approveCmd = plan.approval.onApproveCommand
        const autoRunReconstruct =
          approveCmd?.type === "trigger-reconstruct-3d" &&
          agentSettings.approvals.reconstruct3d === "auto"
        const autoRunDraft =
          approveCmd?.type === "trigger-create-draft" &&
          agentSettings.approvals.createDraft === "auto"
        if (approveCmd && (autoRunReconstruct || autoRunDraft)) {
          const res = onDispatchCommand(approveCmd)
          if (runTokenRef.current === turnToken) {
            flashHighlight(res, res.summary, "auto-approved")
          }
          executedSteps.push({
            id: `st-auto-${Date.now()}`,
            tool: approveCmd.type,
            domain: "compute",
            ok: res.ok,
            summary: `按免审批策略自动执行：${res.summary}`,
            durationMs: 24,
          })
          replyText = replyText
            ? `${replyText}\n- ✓ ${res.summary}（按设置免审批执行）`
            : `已按你在设置中心配置的免审批策略自动执行：**${res.summary}**`
        } else {
          approval = plan.approval
          replyText = replyText
            ? `${replyText}\n\n另外，检测到以下需要人工审批门禁的操作，请确认：`
            : "该任务将调用受管 Core 计算/草稿写入能力，按安全策略需先经你明确批准："
        }
      }

      const lower = effectivePrompt.toLowerCase()
      if (!replyText) {
        const st = viewContext.study
        if (st && (lower.includes("汇总") || lower.includes("体积") || lower.includes("统计") || lower.includes("元数据"))) {
          const rows =
            st.segments.length > 0
              ? [
                  "| 编号 | 结构名称 | 物理体积 (mL) | 体素数 | 显示状态 |",
                  "| :---: | :--- | ---: | ---: | :---: |",
                  ...st.segments.map(
                    (s) =>
                      `| #${s.segmentNumber} | **${s.label}** | ${s.volumeMl.toFixed(2)} | ${s.voxelCount.toLocaleString()} | ${s.visible ? "显示" : "隐藏"} |`,
                  ),
                ].join("\n")
              : "> 当前检查尚未关联分割掩膜，可点击上方工具栏 **AI 模型阅片** 运行自动分割。"
          replyText = `### ${st.name} · 实时空间与定量摘要\n\n- **切层**：第 ${st.sliceIndex + 1} / ${st.sliceCount} 层 · **窗宽/窗位**：\`${st.windowWidth} / ${st.windowLevel}\`\n- **物理间距**：\`${st.spacingMm.map((v) => v.toFixed(2)).join(" × ")} mm\`\n\n${rows}`
          artifact = {
            id: `art-vol-${Date.now()}`,
            title: "调用 Core 执行权威掩膜体积审计",
            subtitle: "按掩膜体素计数口径生成不可变 measurement 成果",
            badge: "Core 计算",
            command: { type: "trigger-compute-volume" },
          }
          thinkingText = "读取实时 PlatformViewContext 中的全部结构体积、体素数与物理间距并汇总为结构化 Markdown 表格。"
        } else if (st) {
          replyText =
            effectiveImages.length > 0
              ? `### 当前处于「本地零网络编排」模式\n\n已捕获当前切片图像（**${effectiveImages[0]!.label ?? "CT 切片"}**），但本地零网络规则引擎不做多模态图像识别。\n\n> 请点击下方输入框左下角的 **模型选择器**，一键切换至你本机已发现的 **Codex / Claude / Pi（如 \`zhipu/glm-5.3-flash\`）** 多模态模型，即可流式识图阅片！`
              : `当前位于检查 **${st.name}**（挂片 **${st.hangingLayout.toUpperCase()}** · 第 **${st.sliceIndex + 1}/${st.sliceCount}** 层 · W/L **${st.windowWidth}/${st.windowLevel}** · ${st.segments.length} 个结构 · ${st.loadedMeshCount} 个 3D 网格）。\n\n你可以直接一句话让我组合操控绝大部分界面与功能，或切换至本地 **Codex / Claude / Pi** 多模态模型进行实时切片阅片分析：\n- **「切深色模式，把窗宽调到肺窗，切纯轮廓模式，跳转到第 45 层」**\n- **「定位最小病灶进入放大精查，打开定量面板算体积」**\n- 输入 \`/context\` 查看完整双栏上下文检查器，输入 \`/settings\` 管理模型服务商。`
          thinkingText = "当前为本地零网络规则编排模式，返回实时空间上下文摘要与模型切换引导。"
        } else {
          const projLines = viewContext.projects
            .map((p) => `- **${p.name}**（${p.studyCount} 项检查）`)
            .join("\n")
          replyText = `### 工作空间概览 · ${viewContext.workspaceName}\n\n当前视图：**${viewContext.activeView}** · 已授权 **${viewContext.projects.length}** 个项目、**${viewContext.studies.length}** 项影像检查：\n\n${projLines || "> 暂无项目，可点击左侧「案例目录」一键载入临床病例。"}\n\n可直接让我**「打开肝脏/肺部检查」**、**「打开案例目录与 uv 脚本」**、**「打开设置」**或**「切换深色模式」**。`
          thinkingText = "读取工作空间项目与检查索引并返回实时概览。"
        }
      }
    }

    if (!abortedMidStream && !llmErrorMessage && humanDeltaCtx.count > 0) {
      activeUiSdkAgent.clearHumanDeltas(humanDeltaCtx.count)
    }

    const callId = `call-${Date.now()}`
    const callSeq = activeSession.modelCalls.length + 1
    const durationMs = Math.max(25, Math.round(performance.now() - tStart))
    const callRecord = buildContextSnapshot({
      id: callId,
      seq: callSeq,
      model: resolvedModelName,
      contextWindow: activeCatalogModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      purpose: "TURN",
      durationMs,
      viewContext: turnOriginViewContext,
      compactedSummary: priorCompactedSummary,
      turns: nextTurnsWithUser,
      latestSteps: executedSteps,
      latestThinking: thinkingText,
      latestReply: replyText,
      humanDeltaSummary: humanDeltaCtx.summaryText,
      uiSdkAgent: activeUiSdkAgent,
      providerUsage,
    })

    const finalAssistantTurn: AgentChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      text: replyText,
      timestamp: now,
      thinkingText,
      workSteps: executedSteps,
      liveJob,
      approval,
      artifact,
      ...(createdOpenArtifacts.length > 0
        ? { openArtifacts: [...createdOpenArtifacts] }
        : {}),
      callId,
      streaming: false,
      startedAtMs,
      ttftMs: measuredTtftMs,
      tokensPerSecond: measuredTps,
      durationMs,
      providerLabel: formatActiveAgentEngineBadge(agentSettings),
      modelLabel: resolvedModelName,
    }

    const derivedTitle =
      priorUiTurns.length === 0 && effectivePrompt.trim().length > 0
        ? effectivePrompt.replace(/\s+/g, " ").trim().slice(0, 36)
        : null

    const nowUpdatedIso = new Date().toISOString()
    const nextTitle =
      derivedTitle &&
      (activeSession.title === scopeTitle ||
        activeSession.title.startsWith(`${scopeTitle} #`))
        ? derivedTitle
        : activeSession.title
    const nextTurnsForPersist: readonly AgentChatTurn[] = [
      ...nextTurnsWithUser,
      finalAssistantTurn,
    ]
    const nextModelCallsForPersist: readonly StudioModelCallRecord[] = [
      ...activeSession.modelCalls,
      callRecord,
    ]
    const sessionSnapshotToPersist: ScopedAgentSession = {
      ...activeSession,
      id: turnUiSessionId,
      scopeKey: activeSession.scopeKey ?? turnScopeKey,
      title: nextTitle,
      turns: nextTurnsForPersist,
      modelCalls: nextModelCallsForPersist,
      updatedAt: nowUpdatedIso,
    }

    updateSessionByScopeAndId(turnScopeKey, turnUiSessionId, (s) => ({
      ...s,
      scopeKey: s.scopeKey ?? turnScopeKey,
      title:
        derivedTitle &&
        (s.title === scopeTitle || s.title.startsWith(`${scopeTitle} #`))
          ? derivedTitle
          : s.title,
      turns: s.turns.map((t) =>
        t.id === assistantTurnId ? finalAssistantTurn : t,
      ),
      modelCalls: [...s.modelCalls, callRecord],
      updatedAt: nowUpdatedIso,
    }))

    void persistSessionToServer(turnScopeKey, sessionSnapshotToPersist, {
      projectId: turnOriginProjectId ?? null,
      studyId: turnOriginVolumeId ?? null,
      modelId: resolvedModelName,
    })

    if (runTokenRef.current === turnToken) {
      setIsRunning(false)
      setRunStartedAtMs(null)
      clearPresence()
    }
  }

  // Handle external prompts triggered from Study AI Reading panel or Spatial Comments
  const executePromptRef = React.useRef(executePrompt)
  executePromptRef.current = executePrompt
  React.useEffect(() => {
    if (!externalPrompt || externalPrompt.nonce === lastExternalNonceRef.current) {
      return
    }
    lastExternalNonceRef.current = externalPrompt.nonce
    if (!isRunning) {
      void executePromptRef.current(externalPrompt.text, {
        forceAttachSlice: externalPrompt.attachSlice !== false,
      })
    }
  }, [externalPrompt, isRunning])

  const handleCopyTurn = React.useCallback(async (turn: AgentChatTurn) => {
    try {
      await navigator.clipboard?.writeText(turn.text)
      setCopiedTurnId(turn.id)
      window.setTimeout(() => {
        setCopiedTurnId((cur) => (cur === turn.id ? null : cur))
      }, 1600)
    } catch {
      // Clipboard unavailable
    }
  }, [])

  const handleRetryLatest = React.useCallback(() => {
    if (isRunning) return
    const lastUser = [...activeSession.turns].reverse().find((t) => t.role === "user")
    if (!lastUser) return
    void executePrompt(lastUser.text, {
      explicitImages: lastUser.images,
    })
  }, [activeSession.turns, isRunning])

  const handleApprovalDecision = async (turnId: string, decision: "approved" | "rejected") => {
    const turn = activeSession.turns.find((t) => t.id === turnId)
    if (!turn?.approval) return
    const backingStorage = runtimeStorageBySessionRef.current.get(activeSession.id)
    const backingSessionId = runtimeSessionIdByUiSessionRef.current.get(activeSession.id)
    if (backingStorage && backingSessionId && turn.approval.runtimeApprovalId) {
      await dismissSidebarPendingApprovals(
        backingStorage,
        backingSessionId,
        decision === "approved" ? "approved_in_sidebar_ui" : "rejected_in_sidebar_ui",
      )
    }
    const patchApproval = (patch: Partial<AgentApprovalPayload>) => {
      updateActiveSession((s) => ({
        ...s,
        turns: s.turns.map((t) =>
          t.id === turnId && t.approval
            ? { ...t, approval: { ...t.approval, ...patch } }
            : t,
        ),
      }))
    }
    patchApproval({ status: decision })
    if (decision !== "approved") return

    if (turn.approval.onApproveCommand) {
      const res = onDispatchCommand(turn.approval.onApproveCommand)
      flashHighlight(res, res.summary, "approval-exec")
      window.setTimeout(() => clearPresence(), 900)
      return
    }

    if (turn.approval.onApproveInstallRuntime && connection) {
      const base = connection.baseUrl.replace(/\/+$/, "")
      const startedAtMs = Date.now()
      const jobTitle = "安装本地深度学习推理环境"
      patchApproval({
        jobProgress: {
          kind: "install-runtime",
          title: jobTitle,
          status: "running",
          progress: 5,
          phase: "resolve",
          message: "正在通过 uv 安装内置深度学习推理环境…",
          logs: [],
          startedAtMs,
        },
      })
      try {
        const res = await (fetchImpl ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args)))(
          `${base}/v1/cases/models/install-runtime`,
          { method: "POST", headers: buildCoreHeaders() },
        )
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          data?: { jobId: string }
          error?: { message?: string }
        }
        if (!res.ok || !body.ok || !body.data?.jobId) {
          throw new Error(body.error?.message || `触发安装失败 (HTTP ${res.status})`)
        }
        await pollLocalAiJob({
          jobId: body.data.jobId,
          kind: "install-runtime",
          title: jobTitle,
          startedAtMs,
          maxTicks: 900,
          onUpdate: (st) => patchApproval({ jobProgress: st }),
        })
      } catch (err) {
        patchApproval({
          jobProgress: {
            kind: "install-runtime",
            title: jobTitle,
            status: "failed",
            progress: 0,
            phase: "error",
            message: safeSidebarErrorMessage(err, "安装本地深度学习推理环境失败"),
            logs: [],
            startedAtMs,
          },
        })
      }
      return
    }

    const liveStudy = viewContextRef.current.study
    if (turn.approval.onApproveSegmentation && connection && liveStudy) {
      const segReq = turn.approval.onApproveSegmentation
      const wsId = viewContextRef.current.workspaceId || connection.workspaceId
      const projectId = liveStudy.projectId ?? viewContextRef.current.activeProjectId
      const [volIdRaw, volRevRaw] = liveStudy.volumeRefLabel.split("@")
      const volumeId = liveStudy.volumeId ?? volIdRaw
      const volumeRevision = liveStudy.volumeRevision ?? (Number(volRevRaw) || 1)
      const startedAtMs = Date.now()
      const jobTitle = `Core AI 分割 · ${segReq.modelDisplayName || segReq.modelId}`
      if (!wsId || !projectId || !volumeId) {
        patchApproval({
          jobProgress: {
            kind: "segment",
            title: jobTitle,
            status: "failed",
            progress: 0,
            phase: "error",
            message: "缺少当前检查的 workspaceId、projectId 或 volumeId",
            logs: [],
            startedAtMs,
          },
        })
        return
      }
      patchApproval({
        jobProgress: {
          kind: "segment",
          title: jobTitle,
          status: "queued",
          progress: 5,
          phase: "preparing",
          message: "正在提交 Core ai.runSegmentation 任务…",
          logs: [],
          startedAtMs,
        },
      })
      try {
        const sdk = createStudioClient({ ...connection, workspaceId: wsId }, fetchImpl)
        const handle = await sdk.ai.runSegmentation(
          {
            volume: { id: volumeId, revision: volumeRevision },
            modelId: segReq.modelId,
            ...(segReq.backend ? { backend: segReq.backend } : {}),
            ...(segReq.device ? { device: segReq.device } : {}),
            fallbackToCpu: true,
            resultMode: "derived-segmentation-set",
            ...(segReq.autoReconstruct3d !== undefined
              ? { autoReconstruct3d: segReq.autoReconstruct3d }
              : {}),
          },
          { workspaceId: wsId, projectId },
        )
        const outcome = await subscribeCoreAiJob({
          jobId: handle.jobId,
          workspaceId: wsId,
          projectId,
          kind: "segment",
          title: jobTitle,
          startedAtMs,
          onUpdate: (st) => patchApproval({ jobProgress: st }),
        })
        if (outcome.status === "succeeded") {
          await onStudyMutated?.()
        }
      } catch (err) {
        patchApproval({
          jobProgress: {
            kind: "segment",
            title: jobTitle,
            status: "failed",
            progress: 0,
            phase: "error",
            message: safeSidebarErrorMessage(err, "本地 AI 分割执行失败"),
            logs: [],
            startedAtMs,
          },
        })
      }
    }
  }

  // Collapsed state: ClinMesh floating pill when running!
  if (!open) {
    if (!isRunning) return null
    return (
      <div
        data-agent-hidden=""
        className="fixed right-4 bottom-4 z-40"
        data-testid="agent-collapsed-running-pill"
      >
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={onExpand}
          className="gap-2 rounded-full border border-brand-clay/50 bg-background/95 shadow-lg backdrop-blur"
        >
          <LoaderCircleIcon className="size-3.5 animate-spin text-brand-clay" aria-hidden="true" />
          <span>助手生成中… 点击展开</span>
        </Button>
      </div>
    )
  }

  const effectiveWidth = wideMode
    ? Math.max(540, Math.min(760, Math.round(typeof window !== "undefined" ? window.innerWidth * 0.48 : 620)))
    : sidebarWidth

  const showSlashPopup = composerText.startsWith("/") && !composerText.includes(" ")

  return (
    <>
      {/* ClinMesh Wide Two-Column Context Inspector Overlay (anchored over left workspace ONLY!) */}
      <StudioContextInspectorOverlay
        open={contextOpen}
        sessionTitle={activeSession.title}
        sidebarWidth={effectiveWidth}
        modelCalls={activeSession.modelCalls}
        livePreviewCall={livePreviewCall}
        contextEvents={activeSession.contextEvents}
        autoCompact={agentSettings.autoCompact}
        onToggleAutoCompact={(enabled) => updateAgentPrefs({ autoCompact: enabled })}
        onCompact={handleCompactContext}
        onReset={handleResetContext}
        onClose={() => setContextOpen(false)}
      />

      <aside
        data-agent-hidden=""
        data-testid="clinmesh-agent-sidebar"
        data-runtime-engine="agent-session-runtime"
        data-runtime-session-id={activeRuntimeSessionId ?? ""}
        data-scope-key={scopeKey}
        className="relative m-1.5 ml-0 flex shrink-0 flex-col overflow-hidden rounded-[14px] border border-border bg-background text-foreground shadow-xs"
        style={{ width: `${effectiveWidth}px` }}
      >
        {/* Drag-resize handle on left border */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整助手侧边栏宽度"
          onMouseDown={handleStartResize}
          title="拖拽调整助手宽度 (320px - 680px)"
          className="absolute top-0 bottom-0 left-0 z-20 w-1.5 cursor-col-resize transition-colors hover:bg-brand-clay/45"
        />

        {/* Calm Single-Row 48px Agent Header (Session Dropdown + 3 Clean Actions) */}
        <header className="relative flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3">
          <button
            type="button"
            onClick={() => setOpenMenu((m) => (m === "history" ? "none" : "history"))}
            data-testid="agent-session-dropdown-trigger"
            title="切换历史会话或创建分支"
            className="flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-muted/70"
          >
            {isRunning ? (
              <span className="size-2 shrink-0 animate-pulse rounded-full bg-brand-clay" />
            ) : (
              <BotIcon className="size-4 shrink-0 text-warm-clay" aria-hidden="true" />
            )}
            <span className="truncate text-[13px] font-semibold text-foreground" data-testid="agent-session-title">
              {activeSession.title}
            </span>
            {activeSession.forkedFrom ? (
              <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">
                分支
              </Badge>
            ) : null}
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="新建助手对话"
              title="新建对话"
              data-testid="clinmesh-agent-new-session-btn"
              onClick={startNewSession}
            >
              <MessageSquarePlusIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="更多助手选项"
              title="更多选项（上下文、宽屏、工具清单、分支、设置）"
              data-testid="clinmesh-agent-more-btn"
              onClick={() => setOpenMenu((m) => (m === "more" ? "none" : "more"))}
            >
              <MoreHorizontalIcon className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="收起助手侧边栏"
              title="收起助手"
              data-testid="clinmesh-agent-collapse-btn"
              onClick={onCollapse}
            >
              <PanelRightCloseIcon className="size-4" />
            </Button>
          </div>

          {/* Overflow Menu (⋯) */}
          {openMenu === "more" ? (
            <div
              data-testid="clinmesh-agent-more-menu"
              className="absolute top-[46px] right-2 z-40 w-56 rounded-xl border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-xl"
            >
              <button
                type="button"
                data-testid="agent-header-context-btn"
                onClick={() => {
                  setOpenMenu("none")
                  setContextOpen((v) => !v)
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  <CpuIcon className="size-3.5 text-warm-clay" />
                  <span>上下文检查器</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">/context</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setWideMode((v) => !v)
                  setOpenMenu("none")
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-muted"
              >
                {wideMode ? <Minimize2Icon className="size-3.5 text-muted-foreground" /> : <Maximize2Icon className="size-3.5 text-muted-foreground" />}
                <span>{wideMode ? "恢复标准宽度" : "宽屏阅读模式"}</span>
              </button>
              <button
                type="button"
                onClick={() => setOpenMenu("capabilities")}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  <WrenchIcon className="size-3.5 text-muted-foreground" />
                  <span>工具与审批能力清单</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">{STUDIO_PLATFORM_TOOL_DEFINITIONS.length}</span>
              </button>
              <button
                type="button"
                data-testid="agent-header-artifacts-btn"
                onClick={() => setOpenMenu("artifacts")}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  <LayersIcon className="size-3.5 text-warm-clay" />
                  <span>Open Artifacts 作品库</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {openArtifactStatus?.artifacts.length ?? 0}
                </span>
              </button>
              <button
                type="button"
                disabled={activeSession.turns.length === 0 || isRunning}
                onClick={forkCurrentSession}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-muted disabled:opacity-40"
              >
                <GitForkIcon className="size-3.5 text-muted-foreground" />
                <span>分支当前对话 (Fork)</span>
              </button>
              <div className="my-1 h-px bg-border" />
              <button
                type="button"
                data-testid="agent-popover-open-settings-btn"
                onClick={() => {
                  setOpenMenu("none")
                  if (onOpenSettings) {
                    onOpenSettings()
                  } else {
                    onDispatchCommand({ type: "navigate-view", view: "settings" })
                  }
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  <Settings2Icon className="size-3.5 text-muted-foreground" />
                  <span>服务商与审批设置</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">/settings</span>
              </button>
            </div>
          ) : null}

          {/* Open Artifacts Library Popover */}
          {openMenu === "artifacts" ? (
            <div
              data-testid="agent-open-artifacts-popover"
              className="absolute top-[46px] right-2 z-40 w-80 max-w-[calc(100%-16px)] rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold">
                  <span>Open Artifacts 作品库</span>
                  <Badge variant="outline" className="h-4 px-1 text-[9.5px]">
                    {openArtifactStatus?.daemonState === "connected"
                      ? "已连接"
                      : openArtifactStatus?.runtimeAvailable
                        ? "按需启动"
                        : "未安装"}
                  </Badge>
                </div>
                <button type="button" onClick={() => setOpenMenu("none")}>
                  <XIcon className="size-3.5 text-muted-foreground hover:text-foreground" />
                </button>
              </div>
              {openArtifactStatus && openArtifactStatus.artifacts.length > 0 ? (
                <div className="max-h-60 space-y-1.5 overflow-y-auto">
                  {openArtifactStatus.artifacts.slice(0, 20).map((item) => {
                    const Icon = openArtifactTypeIcon(item.type)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setOpenMenu("none")
                          if (connection) {
                            void openOpenArtifact(connection, item.id, { fetchImpl })
                              .then((opened) => {
                                onOpenArtifact?.(
                                  {
                                    artifactId: opened.artifact.id,
                                    url: opened.artifact.url,
                                    viewUrl: opened.viewUrl,
                                    title: opened.artifact.title,
                                    artifactType: opened.artifact.type,
                                  },
                                  opened.embedOrigins,
                                )
                              })
                              .catch(() => undefined)
                          }
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/35 px-2.5 py-1.5 text-left hover:border-brand-clay/50 hover:bg-muted"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Icon className="size-3.5 shrink-0 text-warm-clay" />
                          <span className="truncate font-medium text-foreground">
                            {item.title}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                          <span>{formatOpenArtifactTypeLabel(item.type)}</span>
                          <ExternalLinkIcon className="size-2.5" />
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <p className="py-4 text-center text-[11px] text-muted-foreground">
                  暂无作品。在输入框键入 <code className="font-mono">/artifact slides</code> 即可由助手直接创建。
                </p>
              )}
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu("none")
                    setComposerText("/artifact slides ")
                    textareaRef.current?.focus()
                  }}
                  className="text-[11px] font-medium text-warm-clay hover:underline"
                >
                  + 快速新建幻灯片
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu("none")
                    if (onOpenSettings) {
                      onOpenSettings("open-artifact")
                    } else {
                      onDispatchCommand({ type: "navigate-view", view: "settings" })
                    }
                  }}
                  className="text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                >
                  画布设置 →
                </button>
              </div>
            </div>
          ) : null}

          {/* Capabilities Popover */}
          {openMenu === "capabilities" ? (
            <div className="absolute top-[46px] right-2 z-40 w-80 max-w-[calc(100%-16px)] rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl">
              <div className="mb-2 flex items-center justify-between font-semibold">
                <span>自主编排工具 ({STUDIO_PLATFORM_TOOL_DEFINITIONS.length} 项)</span>
                <button type="button" onClick={() => setOpenMenu("none")}>
                  <XIcon className="size-3.5 text-muted-foreground hover:text-foreground" />
                </button>
              </div>
              <div className="max-h-64 space-y-1.5 overflow-y-auto text-[11px]">
                {STUDIO_PLATFORM_TOOL_DEFINITIONS.map((tool) => (
                  <div key={tool.name} className="rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-warm-clay">{tool.name}</span>
                      <Badge
                        variant={tool.requiresApproval ? "outline" : "secondary"}
                        className="h-4 px-1 text-[9.5px]"
                      >
                        {tool.requiresApproval ? "需审批" : tool.name.startsWith("vision_") ? "自主视觉" : tool.domain === "ui-bridge" ? "UI操控" : "Core只读"}
                      </Badge>
                    </div>
                    <div className="mt-0.5 text-[10.5px] text-muted-foreground">{tool.description}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* ClinMesh-aligned Durable History Menu (Search, Scope Switcher, Branch Tree, Rename/Fork/Export/Delete) */}
          {openMenu === "history" ? (
            <StudioAgentHistoryMenu
              scopeSessions={scopeHistorySummaries}
              allSessions={allHistorySummaries}
              activeSessionId={activeSession.id}
              isRunning={isRunning}
              onSearch={handleSearchHistorySessions}
              onSelectSession={(sid) => void handleSelectHistorySession(sid)}
              onCreateSession={startNewSession}
              onRenameSession={handleRenameHistorySession}
              onForkSession={handleForkHistorySession}
              onExportSession={handleExportHistorySession}
              onDeleteSession={handleDeleteHistorySession}
              onClose={() => setOpenMenu("none")}
            />
          ) : null}
        </header>

        {/* Continuous Conversation Stream */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleTranscriptScroll}
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 pt-3.5 pb-8 text-xs"
        >
          {activeSession.compactedSummary ? (
            <div className="flex items-center justify-between rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1.5 text-[10.5px] text-muted-foreground">
              <span>早期历史已压缩为摘要（点右侧查看明细）</span>
              <button
                type="button"
                onClick={() => setContextOpen(true)}
                className="font-medium text-warm-clay hover:underline"
              >
                检查上下文
              </button>
            </div>
          ) : null}

          {activeSession.turns.length === 0 ? (
            <div className="space-y-3 py-3">
              <div className="flex size-9 items-center justify-center rounded-xl border border-border bg-selected-clay text-warm-clay">
                <SparklesIcon className="size-4" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-sm font-semibold">自主空间影像助手已就绪</h2>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  我会按需自动查看 CT 切片、调窗翻层、调用本地 AI 自动分割模型，并严格基于实时空间数据作答——你只需直接描述目标。
                </p>
              </div>
              <div className="space-y-1.5 pt-1">
                {starterPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void executePrompt(prompt)}
                    className="flex w-full items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-left text-[11px] transition-colors hover:border-brand-clay/60 hover:bg-selected-clay/50"
                  >
                    <span>{prompt}</span>
                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {activeSession.turns.map((turn, turnIdx) => {
                const isLatestAssistant =
                  turn.role === "assistant" && turnIdx === activeSession.turns.length - 1
                const showProcessCard =
                  (turn.workSteps && turn.workSteps.length > 0) ||
                  (agentSettings.showLiveThinking && Boolean(turn.thinkingText))
                const isProcessExpanded =
                  expandedProcessIds[turn.id] ??
                  (Boolean(turn.streaming) &&
                    agentSettings.showLiveThinking &&
                    agentSettings.reasoningDisplay === "continuous")
                const steppedLines =
                  !isProcessExpanded &&
                  turn.streaming &&
                  agentSettings.showLiveThinking &&
                  agentSettings.reasoningDisplay === "stepped" &&
                  turn.thinkingText
                    ? extractSteppedLines(turn.thinkingText)
                    : []

                return (
                <div key={turn.id} className="space-y-2">
                  {turn.role === "user" ? (
                    <div className="flex justify-end">
                      <div className="max-w-[88%] rounded-2xl rounded-tr-sm border border-brand-clay/30 bg-selected-clay px-3 py-2 leading-relaxed text-foreground">
                        {turn.images && turn.images.length > 0 ? (
                          <div className="mb-1.5 flex flex-wrap gap-1.5">
                            {turn.images.map((img, i) => (
                              <button
                                key={`${turn.id}-img-${i}`}
                                type="button"
                                onClick={() => setLightboxImage(img)}
                                title={img.label ?? "点击查看大图"}
                                className="group relative overflow-hidden rounded-md border border-border bg-medical-canvas text-left"
                              >
                                <img
                                  src={img.dataUrl}
                                  alt={img.label ?? "附带图像"}
                                  className="h-20 max-w-[140px] object-contain transition-transform group-hover:scale-105"
                                />
                                {img.label ? (
                                  <div className="max-w-[140px] truncate bg-black/75 px-1.5 py-0.5 font-mono text-[9px] text-white">
                                    {img.label}
                                  </div>
                                ) : null}
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <div className="whitespace-pre-wrap break-words">{turn.text}</div>
                      </div>
                    </div>
                  ) : (
                    <div className="ms-assistant-turn space-y-2" data-testid="agent-assistant-turn">
                      {/* Collapsible WorkProcessBlock + Stepped 2-line preview */}
                      {showProcessCard ? (
                        <div className="overflow-hidden rounded-xl border border-border bg-muted/35 text-[11px]">
                          <div className="flex items-center justify-between px-2.5 py-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedProcessIds((prev) => ({
                                  ...prev,
                                  [turn.id]: !isProcessExpanded,
                                }))
                              }
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
                            >
                              {isProcessExpanded ? (
                                <ChevronDownIcon className="size-3.5 shrink-0" />
                              ) : (
                                <ChevronRightIcon className="size-3.5 shrink-0" />
                              )}
                              <CpuIcon className="size-3 shrink-0 text-warm-clay" />
                              <span className="truncate">
                                {turn.streaming
                                  ? turn.thinkingText
                                    ? "正在推理与思考…"
                                    : `执行中 · ${turn.workSteps?.length ?? 0} 步`
                                  : `思考与工具 · ${turn.workSteps?.length ?? 0} 步`}
                              </span>
                            </button>
                            <div className="flex shrink-0 items-center gap-2">
                              {turn.durationMs ? (
                                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                                  {turn.durationMs >= 1000
                                    ? `${(turn.durationMs / 1000).toFixed(1)}s`
                                    : `${turn.durationMs}ms`}
                                </span>
                              ) : null}
                              <button
                                type="button"
                                onClick={() => setContextOpen(true)}
                                className="font-mono text-[10px] text-warm-clay hover:underline"
                                title="在上下文检查器中查看此次调用明细"
                              >
                                上下文
                              </button>
                            </div>
                          </div>

                          {/* Stepped 2-line live thinking preview */}
                          {steppedLines.length > 0 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedProcessIds((prev) => ({ ...prev, [turn.id]: true }))
                              }
                              className="ms-thinking-stepped-window"
                            >
                              {steppedLines.map((ln, idx) => (
                                <span key={idx} className="ms-thinking-stepped-line">
                                  {ln}
                                </span>
                              ))}
                            </button>
                          ) : null}

                          {isProcessExpanded ? (
                            <div className="space-y-1.5 border-t border-border px-2.5 py-2 text-[10.5px]">
                              {agentSettings.showLiveThinking && turn.thinkingText ? (
                                <div className="max-h-44 overflow-y-auto rounded border border-border/70 bg-background/85 p-2 font-sans text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
                                  {turn.thinkingText}
                                </div>
                              ) : null}
                              {(turn.workSteps ?? []).map((ws) => (
                                <div key={ws.id} className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="font-mono font-medium text-warm-clay">{ws.tool}</span>
                                    <div className="text-muted-foreground">{ws.summary}</div>
                                  </div>
                                  <span className="shrink-0 font-mono text-[9.5px] text-muted-foreground">
                                    {ws.durationMs}ms
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Always-Visible Calm Inline Vision Filmstrip when Agent Autonomously Inspected CT Slices */}
                      {(() => {
                        const inspectedThumbs = (turn.workSteps ?? []).flatMap(
                          (ws) => ws.thumbnails ?? [],
                        )
                        if (inspectedThumbs.length === 0) return null
                        return (
                          <div
                            data-testid="agent-inspected-slices-strip"
                            className="rounded-xl border border-border/80 bg-card/90 p-2 text-[11px]"
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                              <span className="flex items-center gap-1 font-medium text-foreground">
                                <EyeIcon className="size-3 text-warm-clay" aria-hidden="true" />
                                {inspectedThumbs.length === 1
                                  ? `已自主查看 · ${inspectedThumbs[0]!.caption}`
                                  : `已自主连续查看 ${inspectedThumbs.length} 帧 CT 切片`}
                              </span>
                              {inspectedThumbs.length === 1 ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const t0 = inspectedThumbs[0]!
                                    onDispatchCommand({
                                      type: "set-window-level",
                                      width: t0.windowWidth,
                                      level: t0.windowLevel,
                                    })
                                    onDispatchCommand({
                                      type: "set-slice",
                                      plane: t0.plane,
                                      sliceIndex: t0.sliceIndex,
                                    })
                                  }}
                                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-warm-clay hover:bg-selected-clay"
                                >
                                  <CrosshairIcon className="size-2.5" />
                                  <span>定位</span>
                                </button>
                              ) : null}
                            </div>
                            <div className="flex gap-1.5 overflow-x-auto pb-0.5">
                              {inspectedThumbs.map((th, thIdx) => (
                                <button
                                  key={`${turn.id}-vis-${thIdx}`}
                                  type="button"
                                  onClick={() =>
                                    setLightboxImage({ dataUrl: th.dataUrl, label: th.caption })
                                  }
                                  title={`${th.caption}（点击查看大图）`}
                                  className="group relative shrink-0 overflow-hidden rounded-lg border border-border bg-[#0f1115]"
                                >
                                  <img
                                    src={th.dataUrl}
                                    alt={th.caption}
                                    className="size-14 object-cover transition-transform group-hover:scale-105"
                                  />
                                  <span className="absolute right-0 bottom-0 left-0 bg-black/75 px-1 py-0.5 text-center font-mono text-[8.5px] text-white">
                                    #{th.sliceIndex + 1}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )
                      })()}

                      {/* Autonomous Local AI Model Loading / Download / Inference Live Progress & UTF-8 Log Stream */}
                      {turn.liveJob ? (
                        <AgentLiveJobCard
                          job={turn.liveJob}
                          onCancel={(jid) => void cancelLocalAiJob(jid)}
                        />
                      ) : null}

                      {/* Live Waiting Line while connecting / thinking / running tools before prose arrives */}
                      {turn.streaming && !turn.text ? (
                        <StudioWaitingLine
                          phase={waitingPhase}
                          detailLabel={waitingDetail}
                          startedAtMs={turn.startedAtMs ?? runStartedAtMs}
                          thinkingText={turn.thinkingText}
                        />
                      ) : null}

                      {/* Editorial GFM Markdown Prose */}
                      {turn.text ? (
                        <div className="px-0.5">
                          <StudioMarkdownRenderer
                            content={turn.text}
                            streaming={Boolean(turn.streaming)}
                          />
                        </div>
                      ) : null}

                      {turn.approval ? (
                        <div
                          data-agent-hidden=""
                          data-testid="agent-approval-card"
                          className="rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-[11px]"
                        >
                          <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
                            <ShieldAlertIcon className="size-3.5" />
                            <span>人工审批门禁 · {turn.approval.title}</span>
                          </div>
                          <div className="mt-1.5 rounded border border-border bg-background/80 px-2 py-1 font-mono text-[10px]">
                            {turn.approval.commandSummary}
                          </div>
                          <div className="mt-1.5 text-muted-foreground">{turn.approval.reason}</div>
                          <div className="mt-2.5 flex items-center gap-2">
                            {turn.approval.status === "pending" ? (
                              <>
                                <Button
                                  type="button"
                                  size="xs"
                                  onClick={() => void handleApprovalDecision(turn.id, "approved")}
                                >
                                  <CheckCircle2Icon data-icon="inline-start" />
                                  {turn.approval.onApproveSegmentation
                                    ? "批准并开始分割"
                                    : turn.approval.onApproveInstallRuntime
                                      ? "批准并一键安装"
                                      : "批准执行"}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  onClick={() => void handleApprovalDecision(turn.id, "rejected")}
                                >
                                  <XCircleIcon data-icon="inline-start" />
                                  拒绝
                                </Button>
                              </>
                            ) : (
                              <Badge variant={turn.approval.status === "approved" ? "default" : "outline"}>
                                {turn.approval.status === "approved" ? "已人工批准" : "已拒绝"}
                              </Badge>
                            )}
                          </div>
                          {turn.approval.jobProgress ? (
                            <div className="mt-2">
                              <AgentLiveJobCard
                                job={turn.approval.jobProgress}
                                onCancel={(jid) => void cancelLocalAiJob(jid)}
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {/* 1-Click Upgrade CTA when genuinely in local-tools mode and a local CLI multimodal provider is ready */}
                      {isLatestAssistant &&
                      !turn.streaming &&
                      agentSettings.mode === "local-tools" &&
                      localProviders.some((p) => p.authReady) ? (
                        (() => {
                          const bestProv = localProviders.find((p) => p.authReady)!
                          const bestModel = bestProv.defaultModelId ?? bestProv.models[0]?.id ?? "zhipu/glm-5.3-flash"
                          return (
                            <div className="pt-1">
                              <Button
                                type="button"
                                size="xs"
                                variant="secondary"
                                data-testid="agent-quick-upgrade-local-cli-btn"
                                onClick={() => {
                                  updateAgentPrefs({
                                    mode: "local-cli",
                                    localProviderId: bestProv.id,
                                    localProviderLabel: bestProv.displayName,
                                    localProviderSource: bestProv.source,
                                    modelId: bestModel,
                                  })
                                  window.setTimeout(() => handleRetryLatest(), 80)
                                }}
                                className="w-full border border-brand-clay/40 bg-selected-clay/60 text-warm-clay hover:bg-selected-clay"
                              >
                                <SparklesIcon className="mr-1 size-3" />
                                一键切换至 {bestProv.displayName}（{bestModel}）并重新分析
                              </Button>
                            </div>
                          )
                        })()
                      ) : null}

                      {/* Open Artifacts Interactive Cards */}
                      {turn.openArtifacts && turn.openArtifacts.length > 0 ? (
                        <div className="space-y-1.5">
                          {turn.openArtifacts.map((oaReceipt) => (
                            <OpenArtifactCard
                              key={oaReceipt.artifactId}
                              receipt={oaReceipt}
                              active={activeOpenArtifactId === oaReceipt.artifactId}
                              onOpen={(target) => {
                                const origins =
                                  openArtifactStatusRef.current?.embedOrigins ?? []
                                onOpenArtifact?.(target, origins)
                              }}
                            />
                          ))}
                        </div>
                      ) : null}

                      {/* Interactive ArtifactCard */}
                      {turn.artifact ? (
                        <button
                          type="button"
                          onClick={() => {
                            const res = onDispatchCommand(turn.artifact!.command)
                            flashHighlight(res, res.summary, turn.artifact!.badge)
                            window.setTimeout(() => clearPresence(), 800)
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-card p-2.5 text-left transition-colors hover:border-brand-clay/60 hover:bg-selected-clay/40"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                              <EyeIcon className="size-3.5 text-warm-clay" />
                              <span className="truncate">{turn.artifact.title}</span>
                            </div>
                            <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
                              {turn.artifact.subtitle}
                            </div>
                          </div>
                          <Badge variant="secondary" className="shrink-0 text-[10px]">
                            {turn.artifact.badge}
                          </Badge>
                        </button>
                      ) : null}

                      {/* ClinMesh Turn Footer Actions & Telemetry */}
                      {!turn.streaming && turn.text ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <div className="ms-turn-actions">
                            <button
                              type="button"
                              title="复制 Markdown 回复"
                              onClick={() => void handleCopyTurn(turn)}
                              className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              {copiedTurnId === turn.id ? (
                                <>
                                  <CheckIcon className="size-2.5 text-emerald-600 dark:text-emerald-400" />
                                  <span>已复制</span>
                                </>
                              ) : (
                                <>
                                  <CopyIcon className="size-2.5" />
                                  <span>复制</span>
                                </>
                              )}
                            </button>
                            {isLatestAssistant ? (
                              <button
                                type="button"
                                title="重新生成"
                                disabled={isRunning}
                                onClick={handleRetryLatest}
                                className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                              >
                                <RefreshCwIcon className="size-2.5" />
                                <span>重试</span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              title="引用到输入框"
                              onClick={() => {
                                const snippet = turn.text.slice(0, 120).replace(/\n+/g, " ")
                                setComposerText((prev) => `> ${snippet}\n\n${prev}`)
                                textareaRef.current?.focus()
                              }}
                              className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <QuoteIcon className="size-2.5" />
                              <span>引用</span>
                            </button>
                            <button
                              type="button"
                              title="在侧边追问 (/side) 中讨论"
                              onClick={() => {
                                setSideChatInput(`针对「${turn.text.slice(0, 48).replace(/\n+/g, " ")}…」：`)
                                setSideChatOpen(true)
                              }}
                              className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <MessageSquareQuoteIcon className="size-2.5" />
                              <span>追问</span>
                            </button>
                          </div>

                          <div className="flex items-center gap-1.5 font-mono text-[9.5px] text-muted-foreground tabular-nums">
                            {turn.ttftMs !== undefined ? (
                              <span>首字 {turn.ttftMs}ms</span>
                            ) : null}
                            {turn.tokensPerSecond !== undefined ? (
                              <span>· {turn.tokensPerSecond} tok/s</span>
                            ) : null}
                            {turn.durationMs !== undefined ? (
                              <span>
                                ·{" "}
                                {turn.durationMs >= 1000
                                  ? `${(turn.durationMs / 1000).toFixed(1)}s`
                                  : `${turn.durationMs}ms`}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
                )
              })}
            </>
          )}

          <div ref={scrollEndRef} />
        </div>

        {/* Floating Jump-to-Bottom Button when user scrolled up during streaming */}
        {!isAtBottom ? (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute right-3 bottom-3 z-10 inline-flex items-center gap-1 rounded-full border border-border bg-card/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-md backdrop-blur hover:bg-selected-clay hover:text-warm-clay"
          >
            <ArrowDownIcon className="size-3" />
            <span>回到最新</span>
          </button>
        ) : null}
        </div>

        {/* Image Lightbox Modal */}
        {lightboxImage ? (
          <div
            role="dialog"
            aria-label="预览附带影像"
            onClick={() => setLightboxImage(null)}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6 backdrop-blur-xs"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="relative max-h-[85vh] max-w-[85vw] overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
            >
              <div className="flex items-center justify-between gap-4 border-b border-border px-3 py-2 text-xs">
                <span className="truncate font-mono">{lightboxImage.label ?? "附带图像"}</span>
                <button type="button" onClick={() => setLightboxImage(null)}>
                  <XIcon className="size-4 text-muted-foreground hover:text-foreground" />
                </button>
              </div>
              <img
                src={lightboxImage.dataUrl}
                alt={lightboxImage.label ?? "附带图像"}
                className="max-h-[75vh] max-w-[80vw] bg-medical-canvas object-contain"
              />
            </div>
          </div>
        ) : null}

        {/* Ephemeral /side SideChat Drawer */}
        {sideChatOpen ? (
          <div className="mx-3 mb-2 rounded-xl border border-border bg-card p-2.5 text-[11px] shadow-md">
            <div className="mb-1.5 flex items-center justify-between font-semibold text-warm-clay">
              <span>侧边追问 (/side · 不污染主上下文)</span>
              <button type="button" onClick={() => setSideChatOpen(false)}>
                <XIcon className="size-3.5 text-muted-foreground hover:text-foreground" />
              </button>
            </div>
            <div className="mb-2 max-h-24 space-y-1 overflow-y-auto text-[10.5px]">
              {sideChatMessages.map((m, i) => (
                <div
                  key={i}
                  className={m.role === "user" ? "text-right font-medium text-warm-clay" : "text-muted-foreground"}
                >
                  {m.text}
                </div>
              ))}
            </div>
            <form
              className="flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                const q = sideChatInput.trim()
                if (!q) return
                setSideChatMessages((prev) => [
                  ...prev,
                  { role: "user", text: q },
                  {
                    role: "assistant",
                    text: `（侧边速答）针对“${q}”：Medical Spatial 采用患者 LPS 毫米坐标，CT 肝脏推荐 W/L 180/55，肺窗 1500/-600，骨窗 1800/400。`,
                  },
                ])
                setSideChatInput("")
              }}
            >
              <input
                type="text"
                value={sideChatInput}
                onChange={(e) => setSideChatInput(e.target.value)}
                placeholder="输入临时追问..."
                className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 text-[11px] outline-none"
              />
              <Button type="submit" size="xs" variant="outline">
                问
              </Button>
            </form>
          </div>
        ) : null}

        {/* Pending Open Artifacts Two-Way Comment / Ask Wakes */}
        {activeSession.pendingOpenArtifactWakes &&
        activeSession.pendingOpenArtifactWakes.length > 0 ? (
          <div
            data-testid="open-artifact-pending-wakes"
            className="mx-2.5 mb-1.5 space-y-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2 text-[11px]"
          >
            <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
              <BellRingIcon className="size-3.5 shrink-0" />
              <span>
                来自 Open Artifacts 的待处理批注 / 提问 ({activeSession.pendingOpenArtifactWakes.length})
              </span>
            </div>
            {activeSession.pendingOpenArtifactWakes.slice(0, 3).map((wake) => (
              <div
                key={wake.wakeId}
                className="flex flex-col gap-1 rounded-lg border border-border/70 bg-background/85 px-2 py-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                  <span className="truncate font-medium text-foreground">
                    {wake.artifactTitle ?? wake.artifactId ?? "Open Artifacts"}
                  </span>
                  <span className="shrink-0">{wake.fromKind}</span>
                </div>
                <p className="line-clamp-2 text-[11px] text-foreground">{wake.text}</p>
                <div className="flex items-center justify-end gap-1.5 pt-0.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void handleDismissWake(activeSession.id, wake.wakeId)}
                    className="h-5 px-1.5 text-[10px]"
                  >
                    忽略
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={isRunning}
                    onClick={() => {
                      const prompt = `[回应 Open Artifacts「${wake.artifactTitle ?? wake.artifactId ?? "产物"}」评论]\n${wake.text}`
                      void handleDismissWake(activeSession.id, wake.wakeId)
                      void executePrompt(prompt)
                    }}
                    className="h-5 px-2 text-[10px]"
                  >
                    让助手处理并回复
                  </Button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* ClinMesh Power Composer (with Top Fade Band, Multimodal Vision Upload + Auto-Slice + Luminous Thinking Picker + Searchable Model Picker + Context Ring!) */}
        <div
          className={`ms-composer-seat border-t border-border p-2.5 ${
            dragActive ? "ring-2 ring-brand-clay ring-inset" : ""
          }`}
          onDragOver={(e) => {
            e.preventDefault()
            setDragActive(true)
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragActive(false)
            if (e.dataTransfer.files?.length) {
              void handleAttachFiles(e.dataTransfer.files)
            }
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            data-testid="agent-image-file-input"
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleAttachFiles(e.target.files)
              }
              e.target.value = ""
            }}
          />

          {showSlashPopup ? (
            <div className="absolute right-2.5 bottom-full left-2.5 z-30 mb-1.5 rounded-xl border border-border bg-popover p-1.5 text-[11px] text-popover-foreground shadow-lg">
              {SLASH_COMMANDS.filter((c) => c.cmd.startsWith(composerText)).map((item) => (
                <button
                  key={item.cmd}
                  type="button"
                  onClick={() => void executePrompt(item.cmd)}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left hover:bg-muted"
                >
                  <span className="font-mono font-semibold text-warm-clay">{item.cmd}</span>
                  <span className="truncate pl-2 text-[10px] text-muted-foreground">{item.desc}</span>
                </button>
              ))}
            </div>
          ) : null}

          {/* Attached Images Tray (Uploaded Images + Captured Live CT Slices) */}
          {attachedImages.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-1.5" data-testid="agent-attached-images-tray">
              {attachedImages.map((img, idx) => (
                <div
                  key={`${img.label ?? "img"}-${idx}`}
                  className="group relative flex items-center gap-1.5 rounded-lg border border-border bg-muted/50 p-1 pr-6"
                >
                  <button
                    type="button"
                    onClick={() => setLightboxImage(img)}
                    className="size-9 shrink-0 overflow-hidden rounded bg-medical-canvas"
                  >
                    <img
                      src={img.dataUrl}
                      alt={img.label ?? "附带图片"}
                      className="size-full object-cover"
                    />
                  </button>
                  <div className="max-w-[120px] min-w-0 text-[10px]">
                    <div className="truncate font-medium text-foreground">
                      {img.label ?? "上传图片"}
                    </div>
                    <div className="text-muted-foreground">将随本轮发送给模型</div>
                  </div>
                  <button
                    type="button"
                    aria-label="移除图片"
                    onClick={() =>
                      setAttachedImages((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="absolute top-1 right-1 rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {pendingUiConfirm ? (
            <div
              data-agent-hidden=""
              data-testid="agent-ui-confirm-card"
              role="alertdialog"
              aria-label="人工确认敏感界面操作"
              className="mb-2 rounded-xl border border-amber-500/50 bg-amber-500/10 p-2.5 text-[11px]"
            >
              <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
                <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>需要人工确认敏感操作</span>
              </div>
              <p className="mt-1 text-foreground">
                {pendingUiConfirm.step.confirm}
              </p>
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="agent-ui-confirm-reject-btn"
                  onClick={() => pendingUiConfirm.resolve(false)}
                >
                  拒绝
                </Button>
                <Button
                  type="button"
                  size="xs"
                  data-testid="agent-ui-confirm-approve-btn"
                  onClick={() => pendingUiConfirm.resolve(true)}
                >
                  确认执行
                </Button>
              </div>
            </div>
          ) : null}

          <div
            data-testid="agent-composer-box"
            className="relative rounded-xl border border-input bg-background p-2 focus-within:border-ring"
          >
            <textarea
              ref={textareaRef}
              rows={1}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onPaste={handleComposerPaste}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault()
                  void executePrompt(composerText)
                }
              }}
              placeholder={
                viewContext.study
                  ? "直接下达阅片或分割任务（我会自动查看切片、调窗翻层），也可粘贴图片…"
                  : "输入指令打开病例、分析影像，或输入 /settings 配置服务商…"
              }
              data-testid="clinmesh-agent-composer-input"
              className="max-h-[132px] min-h-[40px] w-full resize-none bg-transparent text-xs leading-relaxed text-foreground placeholder:text-muted-foreground outline-none"
            />

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <button
                  type="button"
                  title="上传外部图片（报告单、截图；支持 Ctrl+V 粘贴或拖入）"
                  aria-label="上传外部图片"
                  data-testid="agent-upload-image-btn"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <ImagePlusIcon className="size-3.5" />
                </button>

                <StudioModelPicker
                  localProviders={localProviders}
                  refreshing={catalogRefreshing}
                  onRefresh={() => void refreshLocalProviders(true)}
                  onOpenSettings={() => {
                    if (onOpenSettings) {
                      onOpenSettings()
                    } else {
                      onDispatchCommand({ type: "navigate-view", view: "settings" })
                    }
                  }}
                />

                <StudioThinkingPicker activeModel={activeCatalogModel} />
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {/* ClinMesh Circular SVG Context Occupancy Ring right beside Send/Stop! */}
                <StudioContextOccupancyRing
                  latestCall={latestCall}
                  defaultContextWindow={DEFAULT_CONTEXT_WINDOW}
                  open={contextOpen}
                  onToggle={() => setContextOpen((v) => !v)}
                  onCompact={handleCompactContext}
                  compactDisabled={isRunning || activeSession.turns.length <= 2}
                />

                {isRunning ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    onClick={stopGeneration}
                    data-testid="clinmesh-agent-stop-btn"
                    className="shrink-0 whitespace-nowrap"
                  >
                    <SquareIcon className="size-3 fill-current" />
                    停止
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    disabled={!composerText.trim() && attachedImages.length === 0}
                    onClick={() => void executePrompt(composerText)}
                    data-testid="clinmesh-agent-send-btn"
                    className="shrink-0 whitespace-nowrap"
                  >
                    <SendHorizontalIcon className="size-3" />
                    发送
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </aside>
    </>
  )
}
