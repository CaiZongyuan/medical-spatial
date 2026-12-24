import * as React from "react"
import {
  Building2Icon,
  KeyRoundIcon,
  LaptopIcon,
  TerminalIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"

export type StudioSettingsSectionId =
  | "agent-models"
  | "ai-segmentation"
  | "open-artifact"
  | "agent-approvals"
  | "branding"
  | "appearance"
  | "shortcuts"
  | "core-connection"

export type SettingsScopeKind =
  | "device"
  | "device-secret"
  | "host-cli"
  | "workspace"

export interface StudioSettingsSearchItem {
  readonly id: string
  readonly section: StudioSettingsSectionId
  readonly anchor?: string
  readonly title: string
  readonly sectionLabel: string
  readonly keywords: readonly string[]
}

export const STUDIO_SETTINGS_SEARCH_INDEX: readonly StudioSettingsSearchItem[] = [
  {
    id: "local-cli-providers",
    section: "agent-models",
    anchor: "local-cli-providers",
    title: "本机 CLI 服务商自动发现（Codex / Claude Code / Pi）",
    sectionLabel: "模型与 Agent",
    keywords: [
      "codex",
      "claude",
      "pi",
      "cli",
      "provider",
      "local",
      "自动发现",
      "服务商",
      "模型",
      "agent",
    ],
  },
  {
    id: "agent-runtime-mode",
    section: "agent-models",
    anchor: "agent-runtime-mode",
    title: "Agent 运行模式（本机 CLI / BYOK / 本地零网络编排）",
    sectionLabel: "模型与 Agent",
    keywords: ["mode", "mock", "local", "byok", "模式", "离线", "编排"],
  },
  {
    id: "byok-provider",
    section: "agent-models",
    anchor: "byok-provider",
    title: "BYOK 服务商接入与服务端 AES-256-GCM 密钥存储",
    sectionLabel: "模型与 Agent",
    keywords: [
      "api",
      "key",
      "byok",
      "openai",
      "anthropic",
      "gemini",
      "ollama",
      "baseurl",
      "密钥",
      "加密",
    ],
  },
  {
    id: "agent-reasoning",
    section: "agent-models",
    anchor: "agent-reasoning",
    title: "模型选择、思考强度（off–max）与实时思考展开",
    sectionLabel: "模型与 Agent",
    keywords: ["thinking", "reasoning", "effort", "compact", "思考", "推理", "压缩"],
  },
  {
    id: "ai-segmentation-models",
    section: "ai-segmentation",
    anchor: "ai-segmentation-models",
    title: "AI 分割模型预设、自定义名称与权重管理",
    sectionLabel: "AI 分割模型",
    keywords: [
      "total",
      "totalsegmentator",
      "baseline",
      "baselinea",
      "alias",
      "liver",
      "lung",
      "nodule",
      "weights",
      "gpu",
      "cuda",
      "分割",
      "模型",
      "别名",
      "名称",
      "预设",
      "权重",
    ],
  },
  {
    id: "open-artifact-enable",
    section: "open-artifact",
    anchor: "open-artifact-enable",
    title: "Open Artifacts 协作画布（Slides / Sheets / Docs / Data / Motion / 双向评论唤醒）",
    sectionLabel: "Open Artifacts",
    keywords: [
      "open-artifact",
      "open-artifacts",
      "artifact",
      "slides",
      "sheets",
      "docs",
      "whiteboard",
      "motion",
      "canvas",
      "ppt",
      "pptx",
      "协作画布",
      "演示文稿",
      "作品库",
      "守护进程",
    ],
  },
  {
    id: "agent-approvals",
    section: "agent-approvals",
    anchor: "approval-policies",
    title: "第 ② 档操作审批策略（3D 重建 / 草稿 / uv 脚本）",
    sectionLabel: "审批与安全",
    keywords: ["approval", "safety", "3d", "draft", "uv", "审批", "安全", "门禁"],
  },
  {
    id: "agent-tools",
    section: "agent-approvals",
    anchor: "platform-tools",
    title: "全平台 Agent 18 项 UI / Core 操控工具目录",
    sectionLabel: "审批与安全",
    keywords: ["tool", "bridge", "ui", "core", "工具", "权限"],
  },
  {
    id: "hospital-branding",
    section: "branding",
    anchor: "hospital-branding",
    title: "医院品牌、产品名称、院区副标题与自定义 Logo",
    sectionLabel: "医院品牌与 Logo",
    keywords: [
      "brand",
      "branding",
      "logo",
      "hospital",
      "title",
      "favicon",
      "name",
      "医院",
      "品牌",
      "产品名",
      "名称",
      "徽标",
      "院区",
      "定制",
    ],
  },
  {
    id: "color-mode",
    section: "appearance",
    anchor: "color-mode",
    title: "色彩模式（浅色 / 深色 / 跟随系统 · 暖陶配色）",
    sectionLabel: "外观与阅片",
    keywords: ["theme", "dark", "light", "system", "主题", "深色", "浅色", "暖陶"],
  },
  {
    id: "font-density",
    section: "appearance",
    anchor: "font-density",
    title: "界面字号（13–16px）、信息密度与减弱动效",
    sectionLabel: "外观与阅片",
    keywords: ["font", "size", "density", "motion", "字号", "密度", "动效", "无障碍"],
  },
  {
    id: "viewer-defaults",
    section: "appearance",
    anchor: "viewer-defaults",
    title: "阅片默认挂片布局（2×2 / 1+2 / 3D）与轮廓叠加模式",
    sectionLabel: "外观与阅片",
    keywords: ["mpr", "layout", "overlay", "contour", "挂片", "轮廓", "阅片"],
  },
  {
    id: "shortcuts",
    section: "shortcuts",
    anchor: "global-shortcuts",
    title: "全局导航与标注快捷键（Ctrl+K / Ctrl+, / Ctrl+.）",
    sectionLabel: "快捷键",
    keywords: ["shortcut", "hotkey", "ctrl", "kbd", "快捷键", "命令"],
  },
  {
    id: "core-connection",
    section: "core-connection",
    anchor: "core-service-status",
    title: "Core 服务连接、Workspace 状态与 Python VTK Worker",
    sectionLabel: "Core 服务",
    keywords: ["core", "server", "worker", "workspace", "连接", "服务", "工作空间"],
  },
]

export function SettingsScopeBadge({
  scope,
}: {
  readonly scope: SettingsScopeKind
}) {
  if (scope === "device-secret") {
    return (
      <Badge variant="secondary" className="gap-1 text-[11px]">
        <KeyRoundIcon aria-hidden="true" className="size-3" />
        <span>服务端加密凭据 (BYOK)</span>
      </Badge>
    )
  }
  if (scope === "host-cli") {
    return (
      <Badge variant="secondary" className="gap-1 text-[11px]">
        <TerminalIcon aria-hidden="true" className="size-3" />
        <span>宿主机只读发现</span>
      </Badge>
    )
  }
  if (scope === "workspace") {
    return (
      <Badge variant="secondary" className="gap-1 text-[11px]">
        <Building2Icon aria-hidden="true" className="size-3" />
        <span>当前 Workspace</span>
      </Badge>
    )
  }
  return (
    <Badge variant="secondary" className="gap-1 text-[11px]">
      <LaptopIcon aria-hidden="true" className="size-3" />
      <span>仅作用于本设备</span>
    </Badge>
  )
}

export function SettingsSection({
  title,
  description,
  action,
  ariaLabelledBy,
  children,
}: {
  readonly title: React.ReactNode
  readonly description?: React.ReactNode
  readonly action?: React.ReactNode
  readonly ariaLabelledBy?: string
  readonly children: React.ReactNode
}) {
  return (
    <section
      aria-labelledby={ariaLabelledBy}
      className="flex flex-col gap-2.5"
      data-ms="settings-section"
    >
      <div className="flex flex-wrap items-end justify-between gap-3 px-0.5">
        <div className="min-w-0">
          {title}
          {description ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

export function SettingsCard({
  children,
  className = "",
}: {
  readonly children: React.ReactNode
  readonly className?: string
}) {
  return (
    <div
      className={`divide-y divide-border rounded-xl border border-border bg-card text-card-foreground shadow-2xs ${className}`}
      data-ms="settings-card"
    >
      {children}
    </div>
  )
}

export function SettingsRow({
  label,
  description,
  anchor,
  flashing = false,
  children,
}: {
  readonly label: React.ReactNode
  readonly description?: React.ReactNode
  readonly anchor?: string
  readonly flashing?: boolean
  readonly children: React.ReactNode
}) {
  return (
    <div
      className={`flex flex-col gap-3 px-4 py-3.5 transition-colors duration-500 sm:flex-row sm:items-center sm:justify-between ${
        flashing ? "bg-selected-clay/70" : ""
      }`}
      data-ms="settings-row"
      data-flash={flashing ? "true" : undefined}
      data-settings-anchor={anchor}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          {label}
        </div>
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {children}
      </div>
    </div>
  )
}

export function SettingsSwitch({
  id,
  checked,
  disabled = false,
  ariaLabel,
  onCheckedChange,
  testId,
}: {
  readonly id?: string
  readonly checked: boolean
  readonly disabled?: boolean
  readonly ariaLabel: string
  readonly onCheckedChange: (checked: boolean) => void
  readonly testId?: string
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onCheckedChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? "border-brand-clay bg-brand-clay"
          : "border-input bg-muted"
      }`}
    >
      <span
        className={`pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
          checked ? "translate-x-[17px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  )
}
