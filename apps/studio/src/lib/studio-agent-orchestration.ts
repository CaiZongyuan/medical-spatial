/**
 * Studio Platform View Context, Full-Platform UI Action Bridge, and ClinMesh-parity
 * Context Inspection data models (`ModelCallSummary`, `ContextItem`, `ContextEvent`).
 */

import type { MprOverlayRenderMode } from "@/components/MedicalMprViewport"
import type { SurfaceRenderStyle } from "@medical-spatial/imaging/surface-viewport"
import type { MprPlane, StudioToolId } from "@/lib/studio-mpr-geometry"
import type { StudioView } from "@/lib/studio-types"

export type StudyHangingLayout = "2x2" | "1+2" | "refine" | "3d-full" | "focus"
export type StudyInspectorTabId = "layers" | "analysis" | "review" | "drafts"
export type Camera3DPresetId = "anterior" | "posterior" | "lateral" | "superior"

export type StudioTopNavView =
  | "cases"
  | "workbench"
  | "projects"
  | "library"
  | "reviews"
  | "history"
  | "settings"

export interface StudioSegmentBrief {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly visible: boolean
  readonly opacity: number
  readonly voxelCount: number
  readonly volumeMl: number
  readonly colorRgb: readonly [number, number, number]
}

export interface StudioProjectBrief {
  readonly projectId: string
  readonly name: string
  readonly studyCount: number
}

export interface StudioStudyBrief {
  readonly key: string
  readonly projectId: string
  readonly projectName: string
  readonly volumeId: string
  readonly name: string
  readonly sliceCount: number
}

export interface StudioPlatformViewContext {
  readonly workspaceId: string
  readonly workspaceName: string
  readonly theme: "light" | "dark"
  readonly activeView: StudioView
  readonly activeProjectId: string | null
  readonly activeProjectName: string | null
  readonly projects: readonly StudioProjectBrief[]
  readonly studies: readonly StudioStudyBrief[]
  readonly study: {
    readonly projectId?: string
    readonly volumeId?: string
    readonly volumeRevision?: number
    readonly name: string
    readonly volumeRefLabel: string
    readonly segmentationRefLabel: string | null
    readonly sliceIndex: number
    readonly sliceCount: number
    readonly activePlane: MprPlane
    readonly activeTool: StudioToolId
    readonly brushRadiusMm: number
    readonly zoom: number
    readonly windowWidth: number
    readonly windowLevel: number
    readonly hangingLayout: StudyHangingLayout
    readonly overlayMode: MprOverlayRenderMode
    readonly showOverlay: boolean
    readonly leftBrowserOpen: boolean
    readonly inspectorCollapsed: boolean
    readonly inspectorTab: StudyInspectorTabId
    readonly surfaceStyle: SurfaceRenderStyle
    readonly surfaceShellOpacityPct: number
    readonly selectedSegmentId: string | null
    readonly selectedSegmentLabel: string | null
    readonly segments: readonly StudioSegmentBrief[]
    readonly segmentations?: ReadonlyArray<{
      readonly id: string
      readonly revision: number
      readonly name: string
      readonly segmentCount: number
      readonly updatedAt: string
    }>
    readonly loadedMeshCount: number
    readonly pendingReviewCount: number
    readonly spacingMm: readonly [number, number, number]
  } | null
}

/**
 * Full-platform UI & Core orchestration actions executable by the Studio Agent.
 * Covers navigation, theme/dialogs, case opening, hanging layouts, W/L, slice/plane/zoom/tool,
 * segment visibility/opacity/focus, 3D Fresnel style & camera, inspector tabs,
 * live DOM/UI control interaction, and approval-gated Core compute/draft operations.
 */
export type StudioAgentUiCommand =
  // Global Shell & Navigation
  | { readonly type: "navigate-view"; readonly view: StudioTopNavView }
  | { readonly type: "open-project"; readonly projectId: string }
  | { readonly type: "open-study"; readonly projectId?: string; readonly volumeId?: string; readonly query?: string }
  | { readonly type: "set-theme"; readonly theme: "light" | "dark" | "toggle" }
  | { readonly type: "toggle-nav-rail"; readonly collapsed?: boolean }
  | { readonly type: "open-dialog"; readonly dialog: "search" | "create-project" | "import" | "project-import" | "connection" }
  | { readonly type: "refresh-workspace" }
  // Study Workspace Layout & Tools
  | { readonly type: "set-hanging-layout"; readonly layout: StudyHangingLayout }
  | { readonly type: "set-active-plane"; readonly plane: MprPlane }
  | { readonly type: "set-active-tool"; readonly tool: StudioToolId }
  | { readonly type: "set-brush-radius"; readonly radiusMm: number }
  | { readonly type: "set-zoom"; readonly zoom: number }
  | { readonly type: "reset-view" }
  | { readonly type: "set-slice"; readonly sliceIndex: number; readonly plane?: MprPlane }
  | { readonly type: "step-slice"; readonly delta: number; readonly plane?: MprPlane }
  | { readonly type: "set-window-level"; readonly width: number; readonly level: number }
  | { readonly type: "set-overlay-mode"; readonly showOverlay: boolean; readonly mode?: MprOverlayRenderMode }
  // Segments & Panels
  | { readonly type: "select-segmentation"; readonly segmentationId: string }
  | { readonly type: "focus-segment"; readonly segmentId: string; readonly enterFocus?: boolean }
  | { readonly type: "set-segment-visibility"; readonly segmentId: string; readonly visible: boolean }
  | { readonly type: "set-segment-opacity"; readonly segmentId: string; readonly opacity: number }
  | { readonly type: "set-segment-review-tag"; readonly segmentId: string; readonly tag: "confirmed" | "pending" }
  | { readonly type: "set-left-browser"; readonly open: boolean; readonly tab?: "structures" | "series" }
  | { readonly type: "set-inspector"; readonly open: boolean; readonly tab?: StudyInspectorTabId }
  // 3D Surface
  | { readonly type: "set-3d-style"; readonly style: SurfaceRenderStyle; readonly shellOpacityPct?: number }
  | { readonly type: "set-3d-camera"; readonly preset: Camera3DPresetId }
  // Core Spatial / Authoritative Operations
  | { readonly type: "trigger-compute-volume" }
  | { readonly type: "trigger-reconstruct-3d" }
  | { readonly type: "trigger-save-scene"; readonly name?: string }
  | { readonly type: "trigger-save-landmark"; readonly label?: string }
  | { readonly type: "trigger-create-draft" }
  | { readonly type: "trigger-undo" }
  | { readonly type: "trigger-redo" }
  // Generic DOM/UI Control Click (ClinMesh ui_act parity)
  | { readonly type: "click-ui-control"; readonly testId?: string; readonly labelQuery?: string }

export interface StudioUiCommandExecutionResult {
  readonly ok: boolean
  readonly summary: string
  readonly highlightTarget?: HTMLElement | null
  readonly highlightLabel?: string
}

export interface InspectedSliceResult {
  readonly dataUrl: string
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly sliceCount: number
  readonly windowWidth: number
  readonly windowLevel: number
  readonly crosshairLPS: readonly [number, number, number]
  readonly huAtCrosshair: number | null
  readonly caption: string
}

export interface StudioAgentBridgeController {
  readonly dispatchCommand: (cmd: StudioAgentUiCommand) => StudioUiCommandExecutionResult
  readonly captureActiveViewportPng: () => string | null
  readonly inspectSlice?: (params: {
    readonly plane?: MprPlane
    readonly sliceIndex?: number
    readonly windowPreset?: "abdomen" | "liver" | "lung" | "bone" | "current"
    readonly windowWidth?: number
    readonly windowLevel?: number
    readonly showOverlay?: boolean
  }) => Promise<InspectedSliceResult | null>
  readonly inspectMultiSlice?: (params: {
    readonly plane?: MprPlane
    readonly sliceIndices: readonly number[]
    readonly windowPreset?: "abdomen" | "liver" | "lung" | "bone" | "current"
    readonly windowWidth?: number
    readonly windowLevel?: number
    readonly showOverlay?: boolean
  }) => Promise<readonly InspectedSliceResult[]>
}

/** Discovered live UI controls inside Studio workspace (excluding data-agent-hidden) */
export interface DiscoveredUiControl {
  readonly id: string
  readonly tag: string
  readonly role: string
  readonly label: string
  readonly testId?: string
  readonly disabled: boolean
  readonly pressed?: boolean
  readonly confirm?: string
}

export function discoverInteractiveUiControls(maxItems = 48): readonly DiscoveredUiControl[] {
  if (typeof document === "undefined") return []
  const main = document.querySelector("main") ?? document.body
  const nodes = main.querySelectorAll<HTMLElement>(
    'button, [role="tab"], [role="button"], input[type="range"], select',
  )
  const out: DiscoveredUiControl[] = []
  let idx = 0
  for (const el of nodes) {
    if (out.length >= maxItems) break
    if (
      el.closest("[data-agent-hidden]") ||
      el.closest("[data-agent-secret]") ||
      el.closest('[aria-hidden="true"]') ||
      el.closest("[inert]") ||
      el.closest(".hidden")
    ) {
      continue
    }
    const style = window.getComputedStyle(el)
    if (style.display === "none" || style.visibility === "hidden") continue
    const label = (
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.textContent ||
      el.getAttribute("data-testid") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim()
    if (!label) continue
    idx += 1
    const testId = el.getAttribute("data-testid") ?? undefined
    const pressedAttr = el.getAttribute("aria-pressed") ?? el.getAttribute("aria-selected")
    const confirmHost = el.closest<HTMLElement>("[data-agent-confirm]")
    const confirmText = confirmHost?.getAttribute("data-agent-confirm")?.trim() || undefined
    out.push({
      id: testId ?? `ui-${idx}`,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
      label: label.slice(0, 64),
      ...(testId ? { testId } : {}),
      disabled: (el as HTMLButtonElement).disabled === true,
      ...(pressedAttr === "true" || pressedAttr === "false"
        ? { pressed: pressedAttr === "true" }
        : {}),
      ...(confirmText ? { confirm: confirmText } : {}),
    })
  }
  return out
}

export function clickDiscoveredUiControl(
  query: {
    readonly testId?: string
    readonly labelQuery?: string
  },
  options?: {
    readonly allowConfirmed?: (confirmMessage: string) => boolean
  },
): StudioUiCommandExecutionResult {
  if (typeof document === "undefined") {
    return { ok: false, summary: "DOM 不可用" }
  }
  const tryClickSafe = (
    el: HTMLElement,
    fallbackLabel: string,
    summaryPrefix: string,
  ): StudioUiCommandExecutionResult => {
    if (
      el.closest("[data-agent-hidden]") ||
      el.closest("[data-agent-secret]") ||
      el.closest('[aria-hidden="true"]') ||
      el.closest("[inert]")
    ) {
      return {
        ok: false,
        summary: `该控件受人工权限保护（data-agent-hidden），禁止通过 DOM 触发`,
      }
    }
    const confirmHost = el.closest<HTMLElement>("[data-agent-confirm]")
    if (confirmHost) {
      const confirmMsg =
        confirmHost.getAttribute("data-agent-confirm")?.trim() || fallbackLabel
      if (!options?.allowConfirmed || !options.allowConfirmed(confirmMsg)) {
        return {
          ok: false,
          summary: `需要人工确认：「${confirmMsg}」`,
        }
      }
    }
    el.click()
    const lbl = (el.getAttribute("aria-label") || el.textContent || fallbackLabel)
      .trim()
      .slice(0, 32)
    return {
      ok: true,
      summary: summaryPrefix,
      highlightTarget: el,
      highlightLabel: lbl,
    }
  }

  if (query.testId) {
    const el = document.querySelector<HTMLElement>(
      `[data-testid="${CSS.escape(query.testId)}"]`,
    )
    if (el) {
      return tryClickSafe(el, query.testId, `已点击控件 [${query.testId}]`)
    }
  }
  if (query.labelQuery) {
    const q = query.labelQuery.trim().toLowerCase()
    const main = document.querySelector("main") ?? document.body
    const nodes = main.querySelectorAll<HTMLElement>('button, [role="tab"], [role="button"]')
    for (const el of nodes) {
      if (
        el.closest("[data-agent-hidden]") ||
        el.closest("[data-agent-secret]") ||
        el.closest(".hidden")
      ) {
        continue
      }
      const text = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`
        .toLowerCase()
        .trim()
      if (text.includes(q)) {
        const lbl = (el.getAttribute("aria-label") || el.textContent || query.labelQuery)
          .trim()
          .slice(0, 32)
        return tryClickSafe(el, lbl, `已操作界面控件「${lbl}」`)
      }
    }
  }
  return { ok: false, summary: `未找到匹配的可见控件（${query.testId ?? query.labelQuery ?? ""}）` }
}

export function buildScopeKey(ctx: StudioPlatformViewContext): string {
  const ws = ctx.workspaceId || "default"
  const proj = ctx.activeProjectId ?? "workspace"
  const vol = ctx.study?.volumeRefLabel ?? ctx.activeView
  return `${ws}:${proj}:${vol}`
}

// ─── ClinMesh-Parity Context Inspection Models ────────────────────────────────

export type ContextItemKind =
  | "INSTRUCTIONS"
  | "SPATIAL_CONTEXT"
  | "TOOL_DEFINITION"
  | "COMPACTED_SUMMARY"
  | "USER_MESSAGE"
  | "ASSISTANT_MESSAGE"
  | "REASONING"
  | "TOOL_CALL"
  | "TOOL_RESULT"

export type ContextCompositionSegmentKey =
  | "system_prompt"
  | "tool_definitions"
  | "spatial_context"
  | "compacted_summary"
  | "messages"
  | "tool_calls"
  | "tool_results"
  | "thinking"
  | "remaining"

export interface StudioContextItem {
  readonly id: string
  readonly kind: ContextItemKind
  readonly label?: string
  readonly source?: "BUILTIN" | "UI_BRIDGE" | "CORE" | "LLM"
  readonly content: string
  readonly tokens: number
}

export interface StudioModelCallRecord {
  readonly id: string
  readonly seq: number
  readonly startedAt: string
  readonly durationMs: number
  readonly model: string
  readonly purpose: "TURN" | "COMPACTION"
  readonly contextWindow: number
  readonly usage: {
    readonly promptTokens: number
    readonly completionTokens: number
    readonly cacheReadTokens: number
    readonly source: "provider" | "estimated" | "local"
  }
  readonly byKind: Readonly<Record<ContextItemKind, number>>
  readonly includedItems: readonly StudioContextItem[]
  readonly responseItems: readonly StudioContextItem[]
}

export interface StudioContextEventRecord {
  readonly id: string
  readonly kind: "COMPACT" | "RESET" | "RETRY_OMIT"
  readonly createdAt: string
  readonly afterCallSeq: number
  readonly removedCount: number
  readonly reclaimedTokens: number
  readonly summarizedByModel: boolean
}

export interface StudioAgentPresenceState {
  readonly active: boolean
  readonly phase: "idle" | "perceive" | "navigate" | "compute" | "verify" | "approval"
  readonly headline: string
  readonly sublabel: string | null
  readonly highlightRect: { left: number; top: number; width: number; height: number } | null
  readonly highlightLabel: string | null
}

/** Approximate token counter (CJK chars ~1.35 tok, ASCII ~0.28 tok/char) */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1
  }
  const rest = text.length - cjk
  return Math.max(1, Math.round(cjk * 1.35 + rest * 0.28))
}

/** Platform Tool Catalog exposed both to LLM function-calling AND to the Context Browser */
export const STUDIO_PLATFORM_TOOL_DEFINITIONS: ReadonlyArray<{
  readonly name: string
  readonly domain: "ui-bridge" | "core-read" | "core-compute"
  readonly requiresApproval: boolean
  readonly description: string
  readonly parameters: Record<string, unknown>
}> = [
  {
    name: "ui_navigate_view",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "切换 Studio 顶层视图（cases 案例与uv脚本 / workbench 工作台 / projects 项目 / library 影像库 / reviews 审核队列 / history 研究记录 / settings 设置中心）",
    parameters: {
      type: "object",
      properties: {
        view: { type: "string", enum: ["cases", "workbench", "projects", "library", "reviews", "history", "settings"] },
      },
      required: ["view"],
    },
  },
  {
    name: "ui_open_study",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "按名称或标识打开授权工作空间中的某项 CT 检查进入阅片工作区",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "病例名、项目名或 volumeId 关键词" },
      },
      required: ["query"],
    },
  },
  {
    name: "ui_set_theme",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "切换 Studio 外观主题（light 浅色 / dark 深色 / toggle 切换）",
    parameters: {
      type: "object",
      properties: { theme: { type: "string", enum: ["light", "dark", "toggle"] } },
      required: ["theme"],
    },
  },
  {
    name: "ui_open_dialog",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "打开 Studio 弹窗（search 全局搜索 / create-project 新建项目 / import 导入影像 / project-import 导入项目包 / connection Core连接设置）",
    parameters: {
      type: "object",
      properties: {
        dialog: { type: "string", enum: ["search", "create-project", "import", "project-import", "connection"] },
      },
      required: ["dialog"],
    },
  },
  {
    name: "ui_set_hanging_layout",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "切换阅片挂片布局（2x2 三平面+3D / 1+2 轴位主控 / refine 单层精修 / 3d-full 全屏3D / focus 2×2病灶放大精查）",
    parameters: {
      type: "object",
      properties: { layout: { type: "string", enum: ["2x2", "1+2", "refine", "3d-full", "focus"] } },
      required: ["layout"],
    },
  },
  {
    name: "ui_set_window_level",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "设置 CT 窗宽窗位（如肝脏 180/55、腹部 400/40、肺窗 1500/-600、骨窗 1800/400）",
    parameters: {
      type: "object",
      properties: {
        width: { type: "number" },
        level: { type: "number" },
      },
      required: ["width", "level"],
    },
  },
  {
    name: "ui_set_slice",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "跳转到指定平面的切层号（0-based）或按相对步进翻层",
    parameters: {
      type: "object",
      properties: {
        sliceIndex: { type: "integer" },
        plane: { type: "string", enum: ["axial", "coronal", "sagittal"] },
      },
      required: ["sliceIndex"],
    },
  },
  {
    name: "ui_set_overlay_mode",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "控制分割叠加显示开关及渲染样式（contour 纯净灰阶轮廓 / both 轮廓+填充 / fill 色块填充）",
    parameters: {
      type: "object",
      properties: {
        showOverlay: { type: "boolean" },
        mode: { type: "string", enum: ["both", "contour", "fill"] },
      },
      required: ["showOverlay"],
    },
  },
  {
    name: "ui_focus_segment",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "选中指定分割/病灶结构，自动将三平面十字线跳转至其中心，并可选进入 2×2 放大精查模式",
    parameters: {
      type: "object",
      properties: {
        segmentId: { type: "string" },
        enterFocus: { type: "boolean" },
      },
      required: ["segmentId"],
    },
  },
  {
    name: "ui_set_segment_visibility",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "显示或隐藏某个解剖结构/病灶图层，或调整其透明度（0.05–1.0）",
    parameters: {
      type: "object",
      properties: {
        segmentId: { type: "string" },
        visible: { type: "boolean" },
        opacity: { type: "number" },
      },
      required: ["segmentId"],
    },
  },
  {
    name: "ui_set_3d_appearance",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "设置 WebGL2 3D 表面 Fresnel 渲染预设（standard / glacier 冰川 / ivory 象牙 / wireframe 线框）、外膜透明度百分比及相机方位（anterior / posterior / lateral / superior）",
    parameters: {
      type: "object",
      properties: {
        style: { type: "string", enum: ["standard", "glacier", "ivory", "wireframe"] },
        shellOpacityPct: { type: "number" },
        cameraPreset: { type: "string", enum: ["anterior", "posterior", "lateral", "superior"] },
      },
    },
  },
  {
    name: "ui_select_segmentation",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "当当前 CT 检查关联了多份分割结果（例如不同 AI 模型产出或参考分割）时，按 segmentationId 或名称关键词切换当前激活展示的分割版本与 3D 表面",
    parameters: {
      type: "object",
      properties: {
        segmentationId: { type: "string", description: "目标分割 ID（如 seg-xxxx）或名称关键词（如 BaselineA）" },
      },
      required: ["segmentationId"],
    },
  },
  {
    name: "ui_set_panel",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "展开或收起右侧检查器（Inspector），并切换到指定标签页（layers 图层 / analysis 定量与3D / review 空间批注与审核 / drafts 草稿与场景）",
    parameters: {
      type: "object",
      properties: {
        open: { type: "boolean" },
        tab: { type: "string", enum: ["layers", "analysis", "review", "drafts"] },
      },
      required: ["open"],
    },
  },
  {
    name: "ui_set_tool",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "切换交互工具（crosshair / pan / zoom / window-level / brush / erase / contour-fill / comment-point / comment-roi）或调整画笔物理半径/缩放倍数",
    parameters: {
      type: "object",
      properties: {
        tool: { type: "string" },
        brushRadiusMm: { type: "number" },
        zoom: { type: "number" },
      },
    },
  },
  {
    name: "vision_inspect_slice",
    domain: "ui-bridge",
    requiresApproval: false,
    description:
      "自主查看当前或指定平面的实时 CT 切片画面。支持同时切面、翻层、切窗宽窗位预设（abdomen/liver/lung/bone）或隐藏叠加，自动等待渲染完成并向模型返回真实图像。当用户询问切片表现、病灶特征或你不确定画面内容时，直接自主调用此工具查看，无需让用户手动截屏。",
    parameters: {
      type: "object",
      properties: {
        plane: { type: "string", enum: ["axial", "coronal", "sagittal"], description: "切面方向，默认当前活动切面" },
        sliceIndex: { type: "integer", description: "0-based 切片层号（可选）" },
        windowPreset: { type: "string", enum: ["abdomen", "liver", "lung", "bone", "current"], description: "窗宽窗位预设（如查看肝脏病灶优先选 liver）" },
        windowWidth: { type: "number", description: "自定义窗宽（可选）" },
        windowLevel: { type: "number", description: "自定义窗位（可选）" },
        showOverlay: { type: "boolean", description: "是否显示分割轮廓叠加（可选）" },
        reason: { type: "string", description: "简短中文说明本次查看目的，将展示在思考步骤中" },
      },
      required: ["reason"],
    },
  },
  {
    name: "vision_inspect_multislice",
    domain: "ui-bridge",
    requiresApproval: false,
    description:
      "连续自主浏览 2–5 个相邻或关键层面的 CT 切片（例如沿肝脏或肺野上下扫描），一次性获取多帧真实切片图像以确认病灶范围与连续性。",
    parameters: {
      type: "object",
      properties: {
        plane: { type: "string", enum: ["axial", "coronal", "sagittal"] },
        sliceIndices: {
          type: "array",
          items: { type: "integer" },
          minItems: 2,
          maxItems: 5,
          description: "2 到 5 个 0-based 切片层号",
        },
        windowPreset: { type: "string", enum: ["abdomen", "liver", "lung", "bone", "current"] },
        showOverlay: { type: "boolean" },
        reason: { type: "string", description: "简短中文说明连续扫层目的" },
      },
      required: ["sliceIndices", "reason"],
    },
  },
  {
    name: "ai_list_local_models",
    domain: "core-read",
    requiresApproval: false,
    description:
      "查询本机内置 uv AI 推理服务的可用分割模型清单（含用户在设置页面自定义的显示名称、启用状态、默认模型）、GPU/CUDA 运行时与各模型权重就绪状态。",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "ai_download_model_weights",
    domain: "core-compute",
    requiresApproval: false,
    description:
      "按需下载指定本地分割模型的预训练权重并实时汇报下载进度与 UTF-8 详细日志（支持传入模型 ID 或用户自定义显示名称）。",
    parameters: {
      type: "object",
      properties: {
        modelId: {
          type: "string",
          description: "模型 ID（先通过 ai_list_local_models 查询）或用户在设置中配置的自定义名称",
        },
      },
      required: ["modelId"],
    },
  },
  {
    name: "ai_install_local_runtime",
    domain: "core-compute",
    requiresApproval: true,
    description:
      "【需人工审批】当 ai_list_local_models 显示本机尚未安装本地深度学习推理依赖时，一键通过 uv 自动安装（支持 GPU CUDA 加速）。",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "给用户展示的安装说明" },
      },
      required: ["reason"],
    },
  },
  {
    name: "ai_run_local_segmentation",
    domain: "core-compute",
    requiresApproval: false,
    description:
      "在当前打开的 CT 检查上加载本地 AI 分割模型并执行自动分割（权重未缓存时自动下载权重），实时流式汇报下载/加载/GPU推理/Core入库/3D VTK 重建全过程日志，并自动切换视图加载结果。支持传模型 ID 或用户在设置中心自定义的显示名称。默认免审批直接执行（不修改正式认可基线）；若用户在设置中开启了逐条审批则先弹出确认卡片。",
    parameters: {
      type: "object",
      properties: {
        modelId: {
          type: "string",
          description: "模型 ID 或设置中心配置的自定义显示名称（请先调用 ai_list_local_models 获取最新清单）",
        },
        backend: {
          type: "string",
          enum: ["totalsegmentator", "heuristic-smoke", "http"],
          description: "推理后端，留空则自动继承设置中心默认值",
        },
        device: { type: "string", enum: ["auto", "gpu", "cpu"], description: "计算设备，默认 auto（优先 CUDA GPU）" },
        autoReconstruct3d: { type: "boolean", description: "分割完成后是否自动重建 3D 表面，默认继承设置（true）" },
        reason: { type: "string", description: "简短中文说明本次模型推理的临床目的" },
      },
      required: ["modelId", "reason"],
    },
  },
  {
    name: "ui_click_control",
    domain: "ui-bridge",
    requiresApproval: false,
    description: "直接操作当前页面上任意可见的交互按钮/标签页（按 testId 或中文标签模糊匹配）",
    parameters: {
      type: "object",
      properties: {
        testId: { type: "string" },
        labelQuery: { type: "string" },
      },
    },
  },
  {
    name: "core_measure_volume",
    domain: "core-read",
    requiresApproval: false,
    description: "调用 Core 空间引擎按权威掩膜体素计数口径计算当前选中对象的物理体积（mm³ / mL）",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "core_save_scene_or_landmark",
    domain: "core-read",
    requiresApproval: false,
    description: "将当前视口保存为独立场景（不修改医学分割）或在当前十字线保存患者 LPS 物理标志点",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["scene", "landmark"] },
        name: { type: "string" },
      },
      required: ["kind"],
    },
  },
  {
    name: "core_reconstruct_3d",
    domain: "core-compute",
    requiresApproval: true,
    description: "【需人工审批】调用受管 Python VTK Worker 对当前选中对象执行 Flying Edges 正式 3D 表面重建",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "core_create_draft",
    domain: "core-compute",
    requiresApproval: true,
    description: "【需人工审批】在当前项目内基于参考分割新建独立编辑草稿分支",
    parameters: { type: "object", properties: {} },
  },
]
