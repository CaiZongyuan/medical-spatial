import * as React from "react"
import {
  ArrowLeftIcon,
  BotIcon,
  Building2Icon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CpuIcon,
  EyeIcon,
  EyeOffIcon,
  FlaskConicalIcon,
  KeyboardIcon,
  LayersIcon,
  LockIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PlugZapIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SunIcon,
  TerminalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react"
import type {
  LlmByokProviderKind,
  LlmLocalProviderSource,
  LlmLocalProviderSummary,
  LlmProviderCatalogData,
  LlmRuntimeMode,
  LlmThinkingMode,
  TestLlmProviderResult,
} from "@medical-spatial/contracts"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useTheme } from "@/components/theme-provider"
import {
  STUDIO_PLATFORM_TOOL_DEFINITIONS,
  type StudyHangingLayout,
} from "@/lib/studio-agent-orchestration"
import { StudioEffortSlider } from "@/components/agent/StudioEffortSlider"
import { THINKING_LEVEL_META } from "@/components/agent/StudioThinkingPicker"
import {
  deleteLlmProviderCredential,
  fetchLlmProviderCatalog,
  saveLlmProviderCredential,
  testLlmProviderConnection,
} from "@/lib/studio-agent-providers-api"
import {
  DEFAULT_BYOK_BASE_URLS,
  DEFAULT_BYOK_MODELS,
  formatActiveAgentEngineBadge,
  resetStudioAppearanceSettings,
  updateStudioAgentSettings,
  updateStudioAppearanceSettings,
  useStudioSettings,
  type StudioAgentApprovalMode,
  type StudioFontSizePx,
} from "@/lib/studio-settings-store"
import type {
  StudioConnectionConfig,
  StudioWorkspaceSnapshot,
} from "@/lib/studio-types"
import type { MprOverlayRenderMode } from "@/components/MedicalMprViewport"
import {
  STUDIO_SETTINGS_SEARCH_INDEX,
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
  SettingsSwitch,
  type StudioSettingsSectionId,
} from "./SettingsLayoutPrimitives"
import { AiSegmentationModelsSettings } from "./AiSegmentationModelsSettings"
import { OpenArtifactSettingsSection } from "./OpenArtifactSettingsSection"
import type { OpenArtifactCardTarget } from "@/components/open-artifact/OpenArtifactCard"
import { BrandingSettingsSection } from "./BrandingSettingsSection"

const BYOK_PROVIDER_ITEMS: readonly {
  readonly value: LlmByokProviderKind
  readonly label: string
}[] = [
  { value: "openai-compatible", label: "OpenAI 兼容接口（自定义 Base URL）" },
  { value: "anthropic", label: "Anthropic (Claude)" },
  { value: "gemini", label: "Google Gemini" },
  { value: "ollama", label: "Ollama（本机开源模型）" },
]

const THINKING_MODE_ITEMS: readonly {
  readonly value: LlmThinkingMode
  readonly label: string
}[] = [
  { value: "auto", label: "自动 (auto)" },
  { value: "adaptive", label: "自适应思考 (adaptive)" },
  { value: "budget", label: "固定预算 (budget)" },
]

const AUTH_KIND_LABELS: Record<LlmLocalProviderSummary["authKind"], string> = {
  "api-key": "API Key",
  "bearer-token": "Bearer Token",
  oauth: "OAuth",
  "env-var": "环境变量",
  none: "无凭证",
}

const SOURCE_BADGE_STYLES: Record<LlmLocalProviderSource, string> = {
  codex: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  claude: "border-brand-clay/50 bg-selected-clay text-warm-clay",
  pi: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  return `${Math.round(tokens / 1_000)}k`
}

export interface StudioSettingsViewProps {
  readonly connection: StudioConnectionConfig
  readonly snapshot: StudioWorkspaceSnapshot | null
  readonly sidebarCollapsed: boolean
  readonly initialSection?: StudioSettingsSectionId
  readonly fetchImpl?: typeof globalThis.fetch
  readonly onBackToWorkspace: () => void
  readonly onToggleSidebarDefault: (collapsed: boolean) => void
  readonly onOpenConnectionDialog: () => void
  readonly onOpenAgentSidebar: () => void
  readonly onOpenCasesDirectory: () => void
  readonly onRefreshWorkspace: () => void
  readonly onOpenArtifactTarget?: (
    target: OpenArtifactCardTarget,
    embedOrigins: readonly string[],
  ) => void
  readonly onPromptInAgent?: (promptText: string) => void
}

export function StudioSettingsView({
  connection,
  snapshot,
  sidebarCollapsed,
  initialSection = "agent-models",
  fetchImpl,
  onBackToWorkspace,
  onToggleSidebarDefault,
  onOpenConnectionDialog,
  onOpenAgentSidebar,
  onOpenCasesDirectory,
  onRefreshWorkspace,
  onOpenArtifactTarget,
  onPromptInAgent,
}: StudioSettingsViewProps) {
  const settings = useStudioSettings()
  const { theme, setTheme } = useTheme()

  const [activeSection, setActiveSection] =
    React.useState<StudioSettingsSectionId>(initialSection)
  React.useEffect(() => {
    setActiveSection(initialSection)
  }, [initialSection])
  const [searchQuery, setSearchQuery] = React.useState("")
  const [flashingAnchor, setFlashingAnchor] = React.useState<string | null>(null)

  // Provider discovery & credential state
  const [catalog, setCatalog] = React.useState<LlmProviderCatalogData | null>(null)
  const [catalogLoading, setCatalogLoading] = React.useState(false)
  const [catalogError, setCatalogError] = React.useState<string | null>(null)
  const [sourceFilter, setSourceFilter] = React.useState<"all" | LlmLocalProviderSource>("all")
  const [modelSearch, setModelSearch] = React.useState("")

  // BYOK credential form state (never persisted in browser storage)
  const [apiKeyDraft, setApiKeyDraft] = React.useState("")
  const [showApiKey, setShowApiKey] = React.useState(false)
  const [credBusy, setCredBusy] = React.useState(false)
  const [credFeedback, setCredFeedback] = React.useState<{
    readonly kind: "success" | "error"
    readonly message: string
  } | null>(null)

  // Live connection test
  const [testBusy, setTestBusy] = React.useState(false)
  const [testResult, setTestResult] = React.useState<TestLlmProviderResult | null>(null)
  const [appearanceFeedback, setAppearanceFeedback] = React.useState<string | null>(null)

  const loadCatalog = React.useCallback(
    async (refresh = false) => {
      setCatalogLoading(true)
      setCatalogError(null)
      try {
        const data = await fetchLlmProviderCatalog(connection, {
          refresh,
          fetchImpl,
        })
        setCatalog(data)
      } catch (err) {
        setCatalogError(
          err instanceof Error
            ? err.message
            : "无法连接 Core 服务以发现本地 CLI 服务商。",
        )
      } finally {
        setCatalogLoading(false)
      }
    },
    [connection, fetchImpl],
  )

  React.useEffect(() => {
    void loadCatalog(false)
  }, [loadCatalog])

  const jumpToSearchResult = (
    section: StudioSettingsSectionId,
    anchor?: string,
  ) => {
    setActiveSection(section)
    setSearchQuery("")
    if (anchor) {
      setFlashingAnchor(anchor)
      window.setTimeout(() => {
        const el = document.querySelector(`[data-settings-anchor="${anchor}"]`)
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: settings.appearance.reducedMotion ? "auto" : "smooth", block: "center" })
        }
      }, 40)
      window.setTimeout(() => setFlashingAnchor(null), 1600)
    }
  }

  const searchMatches = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return []
    return STUDIO_SETTINGS_SEARCH_INDEX.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.sectionLabel.toLowerCase().includes(q) ||
        item.keywords.some((kw) => kw.toLowerCase().includes(q)),
    ).slice(0, 6)
  }, [searchQuery])

  const localProviders = catalog?.localProviders ?? []
  const filteredLocalProviders = React.useMemo(() => {
    if (sourceFilter === "all") return localProviders
    return localProviders.filter((p) => p.source === sourceFilter)
  }, [localProviders, sourceFilter])

  const activeLocalProvider = React.useMemo(
    () =>
      settings.agent.localProviderId
        ? localProviders.find((p) => p.id === settings.agent.localProviderId) ?? null
        : null,
    [localProviders, settings.agent.localProviderId],
  )

  const filteredLocalModels = React.useMemo(() => {
    if (!activeLocalProvider) return []
    const q = modelSearch.trim().toLowerCase()
    if (!q) return activeLocalProvider.models
    return activeLocalProvider.models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    )
  }, [activeLocalProvider, modelSearch])

  const selectedLocalModel = React.useMemo(
    () =>
      activeLocalProvider?.models.find((m) => m.id === settings.agent.modelId) ??
      activeLocalProvider?.models[0] ??
      null,
    [activeLocalProvider, settings.agent.modelId],
  )

  const supportedEffortLevels = React.useMemo(() => {
    const allowed = selectedLocalModel?.supportedThinkingLevels
    if (!allowed || allowed.length === 0) return THINKING_LEVEL_META
    const filtered = THINKING_LEVEL_META.filter((item) =>
      allowed.includes(item.value),
    )
    return filtered.length > 0 ? filtered : THINKING_LEVEL_META
  }, [selectedLocalModel])

  const effortSliderIndex = Math.max(
    0,
    supportedEffortLevels.findIndex(
      (item) => item.value === settings.agent.reasoningEffort,
    ),
  )
  const activeEffortDef =
    supportedEffortLevels[effortSliderIndex] ?? supportedEffortLevels[0]!

  const activeStoredCred = catalog?.byokCredentials[settings.agent.byokProvider]

  const handleSelectLocalProvider = (provider: LlmLocalProviderSummary) => {
    setTestResult(null)
    setModelSearch("")
    const nextModel =
      provider.defaultModelId ?? provider.models[0]?.id ?? settings.agent.modelId
    updateStudioAgentSettings({
      mode: "local-cli",
      localProviderId: provider.id,
      localProviderLabel: provider.displayName,
      localProviderSource: provider.source,
      modelId: nextModel,
      ...(provider.defaultThinkingLevel
        ? { reasoningEffort: provider.defaultThinkingLevel }
        : {}),
    })
  }

  const handleByokProviderChange = (nextProvider: LlmByokProviderKind) => {
    setTestResult(null)
    setCredFeedback(null)
    const prevDefaultBase = DEFAULT_BYOK_BASE_URLS[settings.agent.byokProvider]
    const prevDefaultModel = DEFAULT_BYOK_MODELS[settings.agent.byokProvider]
    const trimmedBase = settings.agent.baseUrl.trim()
    const isLegacyOfficialDefault =
      trimmedBase.length > 0 &&
      /^https:\/\/(?:api\.[a-z]+(?:ai|ic)\.com|generativelanguage\.[a-z]+\.com)(?:\/v1(?:beta)?)?\/?$/i.test(
        trimmedBase,
      )
    const nextBase =
      !trimmedBase ||
      trimmedBase === prevDefaultBase ||
      isLegacyOfficialDefault
        ? DEFAULT_BYOK_BASE_URLS[nextProvider]
        : settings.agent.baseUrl
    const nextModel =
      !settings.agent.modelId.trim() ||
      settings.agent.modelId === prevDefaultModel ||
      settings.agent.mode === "local-cli"
        ? DEFAULT_BYOK_MODELS[nextProvider]
        : settings.agent.modelId
    updateStudioAgentSettings({
      mode: "byok",
      byokProvider: nextProvider,
      baseUrl: nextBase,
      modelId: nextModel,
    })
  }

  const handleSaveServerCredential = async () => {
    const trimmed = apiKeyDraft.trim()
    if (!trimmed) return
    setCredBusy(true)
    setCredFeedback(null)
    try {
      await saveLlmProviderCredential(
        connection,
        {
          provider: settings.agent.byokProvider,
          apiKey: trimmed,
          ...(settings.agent.baseUrl.trim()
            ? { baseUrl: settings.agent.baseUrl.trim() }
            : {}),
        },
        fetchImpl,
      )
      setApiKeyDraft("")
      setCredFeedback({
        kind: "success",
        message:
          "API Key 已通过 AES-256-GCM 加密保存到本地 Core 服务端独立凭据文件，浏览器不保存明文密钥。",
      })
      await loadCatalog(false)
    } catch (err) {
      setCredFeedback({
        kind: "error",
        message:
          err instanceof Error ? err.message : "保存服务端加密凭据失败。",
      })
    } finally {
      setCredBusy(false)
    }
  }

  const handleDeleteServerCredential = async () => {
    setCredBusy(true)
    setCredFeedback(null)
    try {
      await deleteLlmProviderCredential(
        connection,
        settings.agent.byokProvider,
        fetchImpl,
      )
      setApiKeyDraft("")
      setCredFeedback({
        kind: "success",
        message: "已清除服务端保存的该服务商个人密钥。",
      })
      await loadCatalog(false)
    } catch (err) {
      setCredFeedback({
        kind: "error",
        message: err instanceof Error ? err.message : "清除服务端密钥失败。",
      })
    } finally {
      setCredBusy(false)
    }
  }

  const handleRunConnectionTest = async () => {
    setTestBusy(true)
    setTestResult(null)
    try {
      const { agent } = settings
      const payload =
        agent.mode === "local-cli"
          ? {
              mode: "local-cli" as const,
              localProviderId: agent.localProviderId ?? undefined,
              modelId:
                agent.modelId.trim() ||
                activeLocalProvider?.defaultModelId ||
                activeLocalProvider?.models[0]?.id,
              reasoningEffort: agent.reasoningEffort,
              thinkingMode: agent.thinkingMode,
            }
          : agent.mode === "byok"
            ? {
                mode: "byok" as const,
                provider: agent.byokProvider,
                ...(agent.baseUrl.trim()
                  ? { baseUrl: agent.baseUrl.trim() }
                  : {}),
                modelId:
                  agent.modelId.trim() ||
                  DEFAULT_BYOK_MODELS[agent.byokProvider],
                ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
                reasoningEffort: agent.reasoningEffort,
                thinkingMode: agent.thinkingMode,
              }
            : {
                mode: agent.mode,
                modelId: agent.modelId,
              }
      const res = await testLlmProviderConnection(connection, payload, {
        fetchImpl,
      })
      setTestResult(res)
    } catch (err) {
      setTestResult({
        ok: false,
        provider:
          settings.agent.mode === "local-cli"
            ? (settings.agent.localProviderId ?? "local-cli")
            : settings.agent.byokProvider,
        modelId: settings.agent.modelId || "default",
        latencyMs: 0,
        errorCode: "LLM_REQUEST_FAILED",
        message: err instanceof Error ? err.message : "连接测试失败。",
      })
    } finally {
      setTestBusy(false)
    }
  }

  const sourceCounts = React.useMemo(() => {
    const counts = { pi: 0, claude: 0, codex: 0 }
    for (const p of localProviders) {
      counts[p.source] += 1
    }
    return counts
  }, [localProviders])

  const navGroups: ReadonlyArray<{
    readonly groupLabel: string
    readonly items: ReadonlyArray<{
      readonly id: StudioSettingsSectionId
      readonly label: string
      readonly icon: typeof CpuIcon
      readonly badge?: string
    }>
  }> = [
    {
      groupLabel: "智能体与模型",
      items: [
        {
          id: "agent-models",
          label: "对话模型与服务商",
          icon: CpuIcon,
          badge: localProviders.length > 0 ? `${localProviders.length} CLI` : undefined,
        },
        {
          id: "ai-segmentation",
          label: "AI 分割模型预设",
          icon: LayersIcon,
        },
        {
          id: "open-artifact",
          label: "Open Artifacts 画布",
          icon: SparklesIcon,
        },
        {
          id: "agent-approvals",
          label: "审批与安全边界",
          icon: ShieldCheckIcon,
        },
      ],
    },
    {
      groupLabel: "工作区与界面",
      items: [
        {
          id: "branding",
          label: "医院品牌与 Logo",
          icon: Building2Icon,
        },
        {
          id: "appearance",
          label: "外观与阅片偏好",
          icon: PaletteIcon,
        },
        {
          id: "shortcuts",
          label: "快捷键与护栏",
          icon: KeyboardIcon,
        },
        {
          id: "core-connection",
          label: "Core 服务状态",
          icon: ServerIcon,
        },
      ],
    },
  ]

  const updateApprovalMode = (
    key: "reconstruct3d" | "createDraft" | "runUvScript",
    mode: StudioAgentApprovalMode,
  ) => {
    updateStudioAgentSettings({
      approvals: {
        ...settings.agent.approvals,
        [key]: mode,
      },
    })
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row"
      data-testid="studio-settings-view"
    >
      {/* ClinMesh-Style Left Settings Navigation Pane */}
      <aside
        aria-label="设置导航"
        className="flex shrink-0 flex-col border-b border-border bg-muted/25 md:w-[244px] md:border-r md:border-b-0"
      >
        <div className="flex flex-col gap-2.5 border-b border-border p-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="settings-back-btn"
            onClick={onBackToWorkspace}
            className="w-full justify-start text-muted-foreground hover:text-foreground"
          >
            <ArrowLeftIcon className="size-3.5" />
            <span>返回工作台</span>
          </Button>

          {/* Instant Settings Search */}
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索设置（codex / claude / pi…）"
              data-testid="settings-search-input"
              className="h-8 pl-8 text-xs"
            />
            {searchMatches.length > 0 ? (
              <div
                className="absolute top-full right-0 left-0 z-30 mt-1 rounded-lg border border-border bg-popover p-1 shadow-lg"
                data-testid="settings-search-results"
              >
                {searchMatches.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => jumpToSearchResult(item.section, item.anchor)}
                    className="flex w-full flex-col rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-selected-clay/70"
                  >
                    <span className="text-xs font-medium text-foreground">
                      {item.title}
                    </span>
                    <span className="text-[10px] text-muted-foreground">
                      {item.sectionLabel}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <nav className="flex flex-1 flex-row gap-4 overflow-x-auto p-3 md:flex-col md:overflow-y-auto">
          {navGroups.map((group) => (
            <div key={group.groupLabel} className="flex shrink-0 flex-col gap-1">
              <div className="hidden px-2.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground md:block">
                {group.groupLabel}
              </div>
              <div className="flex flex-row gap-1 md:flex-col">
                {group.items.map((item) => {
                  const Icon = item.icon
                  const isActive = activeSection === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`settings-nav-${item.id}`}
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => setActiveSection(item.id)}
                      className={`flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-left text-xs transition-colors ${
                        isActive
                          ? "bg-selected-clay font-semibold text-warm-clay shadow-2xs"
                          : "text-foreground/80 hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-4 shrink-0" aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                      {item.badge ? (
                        <Badge
                          variant={isActive ? "default" : "secondary"}
                          className="ml-auto hidden font-mono text-[10px] md:inline-flex"
                        >
                          {item.badge}
                        </Badge>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="hidden border-t border-border p-3 md:block">
          <div className="rounded-lg border border-border bg-card p-2.5 text-[11px]">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <BotIcon className="size-3.5 text-warm-clay" />
              <span>当前 Agent 引擎</span>
            </div>
            <div className="mt-1 truncate font-mono text-[10.5px] text-muted-foreground">
              {formatActiveAgentEngineBadge(settings.agent)}
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onOpenAgentSidebar}
              className="mt-2 w-full"
            >
              <SparklesIcon className="size-3" />
              打开右侧 AI 助手
            </Button>
          </div>
        </div>
      </aside>

      {/* Right Scrollable Settings Workspace */}
      <div className="@container min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
        <div className="mx-auto flex max-w-4xl flex-col gap-7 pb-12">
          {/* SECTION 1: AGENT MODELS & LOCAL CLI PROVIDERS */}
          {activeSection === "agent-models" ? (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-lg font-semibold tracking-tight">
                      模型与 Agent 服务商
                    </h1>
                    <SettingsScopeBadge scope="host-cli" />
                    <SettingsScopeBadge scope="device-secret" />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    参考 ClinMesh 架构：自动只读读取本机 Codex / Claude Code / Pi CLI 服务商，或配置服务端加密 BYOK 与零网络本地编排。
                  </p>
                </div>

                <Badge
                  variant="secondary"
                  data-testid="settings-active-agent-badge"
                  className="gap-1.5 font-mono text-xs"
                >
                  {settings.agent.mode === "local-cli" ? (
                    <TerminalIcon className="size-3 text-warm-clay" />
                  ) : settings.agent.mode === "mock" ? (
                    <FlaskConicalIcon className="size-3 text-warm-clay" />
                  ) : (
                    <CpuIcon className="size-3 text-warm-clay" />
                  )}
                  <span>{formatActiveAgentEngineBadge(settings.agent)}</span>
                </Badge>
              </div>

              {/* Runtime Mode Picker */}
              <SettingsSection
                title={<h2 className="text-sm font-semibold">Agent 运行模式</h2>}
                description="随时在宿主机本地 CLI 服务商、自定义 BYOK 或零网络本地编排之间切换；切换后右侧 AI 助手立即生效。"
              >
                <div
                  className="grid grid-cols-1 gap-2.5 @2xl:grid-cols-3"
                  data-settings-anchor="agent-runtime-mode"
                >
                  {(
                    [
                      {
                        mode: "local-cli" as LlmRuntimeMode,
                        title: "本机 CLI 服务商",
                        desc: "直接复用 ~/.codex、~/.claude、~/.pi/agent 配置，无需手动粘贴密钥",
                        icon: TerminalIcon,
                        badge: `${localProviders.length} 已发现`,
                      },
                      {
                        mode: "byok" as LlmRuntimeMode,
                        title: "自定义 BYOK / Ollama",
                        desc: "接入 OpenAI 兼容、Anthropic、Gemini 或本机 Ollama，密钥服务端加密",
                        icon: PlugZapIcon,
                        badge: "AES-256-GCM",
                      },
                      {
                        mode: "local-tools" as LlmRuntimeMode,
                        title: "本地零网络编排",
                        desc: "确定性解析中文/英文复合操控指令，不外发任何数据，离线可用",
                        icon: ShieldCheckIcon,
                        badge: "零外发",
                      },
                    ] as const
                  ).map((card) => {
                    const Icon = card.icon
                    const active = settings.agent.mode === card.mode
                    return (
                      <button
                        key={card.mode}
                        type="button"
                        data-testid={`agent-mode-card-${card.mode}`}
                        onClick={() => {
                          setTestResult(null)
                          if (
                            card.mode === "local-cli" &&
                            !settings.agent.localProviderId &&
                            localProviders.length > 0
                          ) {
                            const firstReady =
                              localProviders.find((p) => p.authReady) ??
                              localProviders[0]!
                            handleSelectLocalProvider(firstReady)
                            return
                          }
                          updateStudioAgentSettings({ mode: card.mode })
                        }}
                        className={`flex flex-col items-start gap-2 rounded-xl border p-3.5 text-left transition-all ${
                          active
                            ? "border-brand-clay bg-selected-clay/70 shadow-2xs"
                            : "border-border bg-card hover:border-brand-clay/50 hover:bg-muted/35"
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Icon
                              className={`size-4 ${active ? "text-warm-clay" : "text-muted-foreground"}`}
                            />
                            <span className="text-xs font-semibold text-foreground">
                              {card.title}
                            </span>
                          </div>
                          <Badge
                            variant={active ? "default" : "outline"}
                            className="text-[10px]"
                          >
                            {card.badge}
                          </Badge>
                        </div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {card.desc}
                        </p>
                      </button>
                    )
                  })}
                </div>
              </SettingsSection>

              {/* Local CLI Providers Discovery (Codex / Claude / Pi) */}
              <SettingsSection
                title={
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold">
                      本地 CLI 服务商（Codex / Claude Code / Pi）
                    </h2>
                    <Badge variant="outline" className="font-mono text-[10px]">
                      只读发现
                    </Badge>
                  </div>
                }
                description="由本地 Core 服务端只读扫描 ~/.codex、~/.claude 与 ~/.pi/agent 配置；凭据仅在请求期间驻留服务端内存，绝不回传浏览器或写入 SQLite。"
                action={
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="rescan-local-cli-btn"
                    disabled={catalogLoading}
                    onClick={() => void loadCatalog(true)}
                  >
                    <RefreshCwIcon
                      className={catalogLoading ? "size-3 animate-spin" : "size-3"}
                      data-icon="inline-start"
                    />
                    重新扫描
                  </Button>
                }
              >
                <div
                  className={`rounded-xl border border-border bg-card p-3.5 transition-colors duration-500 ${
                    flashingAnchor === "local-cli-providers"
                      ? "bg-selected-clay/70"
                      : ""
                  }`}
                  data-settings-anchor="local-cli-providers"
                  data-testid="local-cli-providers-section"
                >
                  {/* Source Filter Pills */}
                  {localProviders.length > 0 ? (
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(
                          [
                            ["all", `全部 (${localProviders.length})`],
                            ["codex", `Codex (${sourceCounts.codex})`],
                            ["claude", `Claude (${sourceCounts.claude})`],
                            ["pi", `Pi (${sourceCounts.pi})`],
                          ] as const
                        ).map(([id, lbl]) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => setSourceFilter(id)}
                            className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              sourceFilter === id
                                ? "border-brand-clay bg-selected-clay text-warm-clay"
                                : "border-border bg-background text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      {catalog?.scannedAt ? (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          扫描于{" "}
                          {new Date(catalog.scannedAt).toLocaleTimeString("zh-CN")}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {catalogError ? (
                    <Alert variant="destructive" className="mb-2">
                      <CircleAlertIcon className="size-4" />
                      <AlertTitle>本地 CLI 扫描失败</AlertTitle>
                      <AlertDescription className="text-xs">
                        {catalogError}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {catalog?.discoveryEnabled === false ? (
                    <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                      当前 Core 服务实例已关闭本地 CLI 配置发现（`MS_LOCAL_CLI_PROVIDERS=false`）。
                    </div>
                  ) : filteredLocalProviders.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted-foreground">
                      {catalogLoading
                        ? "正在扫描本机 ~/.codex、~/.claude、~/.pi/agent 配置…"
                        : "未检测到匹配的本机 CLI 服务商配置，请确认已配置 Codex / Claude Code / Pi，或使用下方 BYOK / 本地编排模式。"}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {filteredLocalProviders.map((provider) => {
                        const isActive =
                          settings.agent.mode === "local-cli" &&
                          settings.agent.localProviderId === provider.id
                        return (
                          <div
                            key={provider.id}
                            data-testid={`local-provider-card-${provider.id}`}
                            className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 transition-colors ${
                              isActive
                                ? "border-brand-clay bg-selected-clay/50"
                                : "border-border bg-background hover:border-brand-clay/40"
                            }`}
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${SOURCE_BADGE_STYLES[provider.source]}`}
                                >
                                  {provider.source}
                                </span>
                                <span className="text-sm font-semibold text-foreground">
                                  {provider.displayName}
                                </span>
                                <Badge
                                  variant={
                                    provider.authReady ? "outline" : "destructive"
                                  }
                                  className="text-[10px]"
                                >
                                  {provider.authReady
                                    ? `凭证就绪 · ${AUTH_KIND_LABELS[provider.authKind]}`
                                    : "缺凭证"}
                                </Badge>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                                <span>{provider.originPath}</span>
                                {provider.baseUrlHost ? (
                                  <span>· {provider.baseUrlHost}</span>
                                ) : null}
                                <span>· {provider.api}</span>
                                <span>· {provider.models.length} 个模型</span>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <Button
                                type="button"
                                size="xs"
                                variant={isActive ? "default" : "outline"}
                                disabled={!provider.authReady}
                                data-testid={`select-local-provider-${provider.id}`}
                                onClick={() => handleSelectLocalProvider(provider)}
                              >
                                {isActive ? (
                                  <>
                                    <CheckCircle2Icon className="size-3" />
                                    Studio 助手已选用
                                  </>
                                ) : (
                                  "用于 Studio 助手"
                                )}
                              </Button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </SettingsSection>

              {/* Selected Local Provider Model & Reasoning OR BYOK Configuration */}
              {settings.agent.mode === "local-cli" ? (
                <SettingsSection
                  title={<h2 className="text-sm font-semibold">本机 CLI 模型与推理参数</h2>}
                  description="选择该本地服务商下的具体模型与推理强度，所有请求经由本机 Core 服务安全代理转发。"
                  action={
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => updateStudioAgentSettings({ mode: "byok" })}
                    >
                      切回 BYOK
                    </Button>
                  }
                >
                  <SettingsCard>
                    <SettingsRow
                      anchor="agent-reasoning"
                      flashing={flashingAnchor === "agent-reasoning"}
                      label="活动服务商与模型"
                      description={
                        activeLocalProvider
                          ? `${activeLocalProvider.displayName}（${activeLocalProvider.api}）· 共 ${activeLocalProvider.models.length} 个可用模型`
                          : "请先在上方选择一个凭证就绪的本地 CLI 服务商。"
                      }
                    >
                      {activeLocalProvider ? (
                        <div className="flex w-full flex-col gap-2 sm:w-80">
                          {activeLocalProvider.models.length > 8 ? (
                            <Input
                              value={modelSearch}
                              onChange={(e) => setModelSearch(e.target.value)}
                              placeholder={`筛选 ${activeLocalProvider.models.length} 个模型…`}
                              className="h-7 text-xs"
                            />
                          ) : null}
                          <select
                            aria-label="选择本机 CLI 模型"
                            data-testid="settings-local-model-select"
                            value={settings.agent.modelId}
                            onChange={(e) => {
                              setTestResult(null)
                              updateStudioAgentSettings({ modelId: e.target.value })
                            }}
                            className="h-8 w-full rounded-lg border border-input bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-ring"
                          >
                            {!filteredLocalModels.some(
                              (m) => m.id === settings.agent.modelId,
                            ) && settings.agent.modelId ? (
                              <option value={settings.agent.modelId}>
                                {settings.agent.modelId}
                              </option>
                            ) : null}
                            {filteredLocalModels.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name} ({formatContextWindow(m.contextWindow)} ctx)
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : (
                        <Badge variant="outline">未选择本地服务商</Badge>
                      )}
                    </SettingsRow>

                    <div
                      className="space-y-2.5 px-4 py-3.5"
                      data-settings-anchor="agent-effort-slider"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-medium text-foreground">
                            推理强度 (Reasoning Effort)
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {activeEffortDef.desc}
                          </p>
                        </div>
                        <span className="rounded-md bg-selected-clay px-2 py-0.5 font-mono text-xs font-semibold text-warm-clay">
                          {activeEffortDef.short} ({activeEffortDef.value})
                        </span>
                      </div>
                      <StudioEffortSlider
                        ariaLabel="推理强度可视化滑块"
                        levels={supportedEffortLevels.map((l) => ({
                          value: l.value,
                          label: l.short,
                          description: l.desc,
                        }))}
                        valueIndex={effortSliderIndex}
                        testId="settings-effort-slider"
                        onValueIndexChange={(idx) => {
                          const target = supportedEffortLevels[idx]
                          if (target) {
                            updateStudioAgentSettings({
                              reasoningEffort: target.value,
                            })
                          }
                        }}
                      />
                      <div
                        className="grid gap-1"
                        style={{
                          gridTemplateColumns: `repeat(${supportedEffortLevels.length}, minmax(0, 1fr))`,
                        }}
                      >
                        {supportedEffortLevels.map((item) => {
                          const selected =
                            settings.agent.reasoningEffort === item.value
                          return (
                            <button
                              key={item.value}
                              type="button"
                              aria-pressed={selected}
                              data-testid={`settings-effort-tick-${item.value}`}
                              onClick={() =>
                                updateStudioAgentSettings({
                                  reasoningEffort: item.value,
                                })
                              }
                              className={`h-6 rounded-md text-[11px] transition-colors ${
                                selected
                                  ? "bg-selected-clay font-semibold text-warm-clay"
                                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
                              }`}
                            >
                              {item.short}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <SettingsRow
                      label="思考模式 (Thinking Mode)"
                      description="对支持自适应思考的模型（如 Claude 4.x）可选择 adaptive 或固定 token 预算。"
                    >
                      <select
                        aria-label="思考模式"
                        data-testid="settings-thinking-mode-select"
                        value={settings.agent.thinkingMode}
                        onChange={(e) =>
                          updateStudioAgentSettings({
                            thinkingMode: e.target.value as LlmThinkingMode,
                          })
                        }
                        className="h-8 w-44 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                      >
                        {THINKING_MODE_ITEMS.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </SettingsRow>
                  </SettingsCard>
                </SettingsSection>
              ) : null}

              {/* BYOK Provider Connection & Encrypted Server Credential Store */}
              {settings.agent.mode === "byok" ? (
                <div data-agent-hidden="" data-testid="settings-byok-section-hidden">
                <SettingsSection
                  title={<h2 className="text-sm font-semibold">服务商接入（BYOK / Ollama）</h2>}
                  description="API Key 经 AES-256-GCM 加密写入服务端独立凭据文件，绝不留在浏览器 localStorage、业务 SQLite 或日志中。"
                >
                  <SettingsCard>
                    <SettingsRow
                      anchor="byok-provider"
                      flashing={flashingAnchor === "byok-provider"}
                      label="服务商类型"
                      description="支持任意 OpenAI 兼容网关（DeepSeek、通义千问、vLLM、LiteLLM）以及官方 Anthropic / Gemini / 本机 Ollama。"
                    >
                      <select
                        aria-label="BYOK 服务商类型"
                        data-testid="settings-byok-provider-select"
                        value={settings.agent.byokProvider}
                        onChange={(e) =>
                          handleByokProviderChange(
                            e.target.value as LlmByokProviderKind,
                          )
                        }
                        className="h-8 w-64 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                      >
                        {BYOK_PROVIDER_ITEMS.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </SettingsRow>

                    <SettingsRow
                      label="接口地址 (Base URL)"
                      description="留空将使用该服务商默认官方端点。"
                    >
                      <Input
                        value={settings.agent.baseUrl}
                        onChange={(e) => {
                          setTestResult(null)
                          updateStudioAgentSettings({ baseUrl: e.target.value })
                        }}
                        placeholder={
                          DEFAULT_BYOK_BASE_URLS[settings.agent.byokProvider] ||
                          "留空使用官方默认接口，或填写自定义兼容 URL"
                        }
                        data-testid="settings-byok-baseurl-input"
                        className="h-8 w-full font-mono text-xs sm:w-80"
                      />
                    </SettingsRow>

                    <SettingsRow
                      label="模型 ID"
                      description="输入目标服务商支持的模型标识，例如 gpt-4.1-mini、claude-sonnet-4-6、qwen3:32b。"
                    >
                      <Input
                        value={settings.agent.modelId}
                        onChange={(e) => {
                          setTestResult(null)
                          updateStudioAgentSettings({ modelId: e.target.value })
                        }}
                        placeholder={
                          DEFAULT_BYOK_MODELS[settings.agent.byokProvider]
                        }
                        data-testid="settings-byok-model-input"
                        className="h-8 w-full font-mono text-xs sm:w-80"
                      />
                    </SettingsRow>

                    {settings.agent.byokProvider !== "ollama" ? (
                      <div
                        className="space-y-2.5 px-4 py-3.5"
                        data-agent-hidden=""
                        data-testid="settings-byok-credential-block"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-medium text-foreground">
                            API Key（服务端加密存储）
                          </span>
                          {activeStoredCred?.configured ? (
                            <Badge
                              variant="secondary"
                              data-testid="settings-server-cred-badge"
                              className="gap-1 font-mono text-[11px]"
                            >
                              <ShieldCheckIcon className="size-3 text-emerald-600 dark:text-emerald-400" />
                              服务端已加密保存 {activeStoredCred.keyPreview ?? ""}
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="text-[11px]">
                              尚未保存服务端密钥
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Input
                            type={showApiKey ? "text" : "password"}
                            autoComplete="off"
                            spellCheck={false}
                            data-agent-hidden=""
                            data-agent-secret=""
                            data-testid="settings-byok-apikey-input"
                            value={apiKeyDraft}
                            onChange={(e) => {
                              setApiKeyDraft(e.target.value)
                              setCredFeedback(null)
                            }}
                            placeholder={
                              activeStoredCred?.configured
                                ? "输入新 API Key 以覆盖服务端加密凭据（浏览器不留存明文）"
                                : "输入 API Key 后点击「加密保存到服务端」"
                            }
                            className="h-8 min-w-[220px] flex-1 font-mono text-xs"
                          />
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="outline"
                            aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
                            onClick={() => setShowApiKey((v) => !v)}
                          >
                            {showApiKey ? (
                              <EyeOffIcon className="size-3.5" />
                            ) : (
                              <EyeIcon className="size-3.5" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            data-testid="settings-save-cred-btn"
                            disabled={credBusy || !apiKeyDraft.trim()}
                            onClick={() => void handleSaveServerCredential()}
                          >
                            {credBusy ? "保存中…" : "加密保存到服务端"}
                          </Button>
                          {activeStoredCred?.configured ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid="settings-delete-cred-btn"
                              disabled={credBusy}
                              onClick={() => void handleDeleteServerCredential()}
                            >
                              <Trash2Icon className="size-3.5" />
                              清除密钥
                            </Button>
                          ) : null}
                        </div>
                        {credFeedback ? (
                          <Alert
                            variant={
                              credFeedback.kind === "error"
                                ? "destructive"
                                : "default"
                            }
                          >
                            {credFeedback.kind === "error" ? (
                              <CircleAlertIcon className="size-4" />
                            ) : (
                              <CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />
                            )}
                            <AlertDescription className="text-xs">
                              {credFeedback.message}
                            </AlertDescription>
                          </Alert>
                        ) : null}
                      </div>
                    ) : null}
                  </SettingsCard>
                </SettingsSection>
                </div>
              ) : null}

              {/* Assistant Behavior & Connection Test */}
              <SettingsSection
                title={<h2 className="text-sm font-semibold">助手交互、视觉上下文与连通性测试</h2>}
              >
                <SettingsCard>
                  {settings.agent.mode === "byok" ? (
                    <div className="space-y-2.5 px-4 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-medium text-foreground">
                            推理强度 (Reasoning Effort)
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {activeEffortDef.desc}
                          </p>
                        </div>
                        <span className="rounded-md bg-selected-clay px-2 py-0.5 font-mono text-xs font-semibold text-warm-clay">
                          {activeEffortDef.short} ({activeEffortDef.value})
                        </span>
                      </div>
                      <StudioEffortSlider
                        ariaLabel="BYOK 推理强度可视化滑块"
                        levels={THINKING_LEVEL_META.map((l) => ({
                          value: l.value,
                          label: l.short,
                          description: l.desc,
                        }))}
                        valueIndex={Math.max(
                          0,
                          THINKING_LEVEL_META.findIndex(
                            (l) => l.value === settings.agent.reasoningEffort,
                          ),
                        )}
                        testId="settings-byok-effort-slider"
                        onValueIndexChange={(idx) => {
                          const target = THINKING_LEVEL_META[idx]
                          if (target) {
                            updateStudioAgentSettings({
                              reasoningEffort: target.value,
                            })
                          }
                        }}
                      />
                    </div>
                  ) : null}

                  <SettingsRow
                    label="每轮对话强制预附带当前 CT 切片（默认关闭，推荐由 Agent 自主查看）"
                    description="默认关闭：AI 助手已具备自主视觉工具（vision_inspect_slice / vision_inspect_multislice），需要看图时会自动调窗翻层查看；仅在希望每次问答都固定附带当前层时开启。"
                  >
                    <SettingsSwitch
                      checked={settings.agent.autoAttachSliceVision}
                      ariaLabel="阅片时自动附带当前 CT 切片图像"
                      testId="settings-switch-auto-slice-vision"
                      onCheckedChange={(checked) =>
                        updateStudioAgentSettings({
                          autoAttachSliceVision: checked,
                        })
                      }
                    />
                  </SettingsRow>

                  <SettingsRow
                    label="思考过程呈现样式"
                    description="两行步进保持安静紧凑；展开模式实时滚动完整思考流；折叠模式仅展示摘要。"
                  >
                    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                      {(
                        [
                          ["stepped", "两行步进"],
                          ["continuous", "完整展开"],
                          ["collapsed", "默认折叠"],
                        ] as const
                      ).map(([val, lbl]) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() =>
                            updateStudioAgentSettings({ reasoningDisplay: val })
                          }
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            settings.agent.reasoningDisplay === val
                              ? "bg-selected-clay text-warm-clay shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    label="生成时默认展示推理过程与工具步骤"
                    description="开启后可在每轮回复上方直接展开查看调用的工具链、耗时与推理摘要。"
                  >
                    <SettingsSwitch
                      checked={settings.agent.showLiveThinking}
                      ariaLabel="生成时默认展示推理过程与工具步骤"
                      testId="settings-switch-live-thinking"
                      onCheckedChange={(checked) =>
                        updateStudioAgentSettings({ showLiveThinking: checked })
                      }
                    />
                  </SettingsRow>
                  <SettingsRow
                    label="自动上下文压缩 (/compact)"
                    description="会话上下文接近上限时自动提炼结构化摘要，防止截断当前检查的空间元数据。"
                  >
                    <SettingsSwitch
                      checked={settings.agent.autoCompact}
                      ariaLabel="自动上下文压缩"
                      testId="settings-switch-auto-compact"
                      onCheckedChange={(checked) =>
                        updateStudioAgentSettings({ autoCompact: checked })
                      }
                    />
                  </SettingsRow>
                  <SettingsRow
                    label="Agent 操控界面时显示视觉高亮"
                    description="开启后 Agent 执行挂片、调窗、切层或打开面板时会在目标控件上显示暖陶色边框高亮。"
                  >
                    <SettingsSwitch
                      checked={settings.agent.agentPresenceEffects}
                      ariaLabel="Agent 操控界面时显示视觉高亮"
                      testId="settings-switch-presence"
                      onCheckedChange={(checked) =>
                        updateStudioAgentSettings({
                          agentPresenceEffects: checked,
                        })
                      }
                    />
                  </SettingsRow>

                  <div className="space-y-3 px-4 py-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span data-agent-hidden="">
                        <Button
                          type="button"
                          size="sm"
                          data-testid="settings-test-connection-btn"
                          disabled={testBusy}
                          onClick={() => void handleRunConnectionTest()}
                        >
                          {testBusy ? (
                            <RefreshCwIcon className="size-3.5 animate-spin" />
                          ) : (
                            <PlugZapIcon className="size-3.5" />
                          )}
                          {testBusy ? "正在测试连接…" : "测试当前配置连接"}
                        </Button>
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={onOpenAgentSidebar}
                      >
                        <BotIcon className="size-3.5" />
                        打开右侧 AI 助手试用
                      </Button>
                    </div>

                    {testResult ? (
                      <Alert
                        variant={testResult.ok ? "default" : "destructive"}
                        data-testid="settings-test-result"
                      >
                        {testResult.ok ? (
                          <CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <CircleAlertIcon className="size-4" />
                        )}
                        <AlertTitle>
                          {testResult.ok
                            ? `连接成功（${testResult.latencyMs} ms · ${testResult.provider}）`
                            : `连接失败${testResult.errorCode ? ` (${testResult.errorCode})` : ""}`}
                        </AlertTitle>
                        <AlertDescription className="text-xs">
                          {testResult.message}
                          {testResult.replyPreview
                            ? ` · 响应预览：${testResult.replyPreview}`
                            : ""}
                        </AlertDescription>
                      </Alert>
                    ) : null}
                  </div>
                </SettingsCard>
              </SettingsSection>
            </>
          ) : null}

          {/* SECTION 1B: AI SEGMENTATION MODEL PRESETS & ALIASES */}
          {activeSection === "ai-segmentation" ? (
            <AiSegmentationModelsSettings
              connection={connection}
              fetchImpl={fetchImpl}
              flashingAnchor={flashingAnchor}
            />
          ) : null}

          {/* SECTION 1C: OPEN ARTIFACTS HARNESS & LIBRARY */}
          {activeSection === "open-artifact" ? (
            <OpenArtifactSettingsSection
              connection={connection}
              fetchImpl={fetchImpl}
              onOpenArtifactTarget={onOpenArtifactTarget}
              onPromptInAgent={onPromptInAgent}
            />
          ) : null}

          {/* SECTION 2: AGENT APPROVAL POLICIES & SAFETY BOUNDARIES */}
          {activeSection === "agent-approvals" ? (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-lg font-semibold tracking-tight">
                      Agent 审批策略与安全边界
                    </h1>
                    <SettingsScopeBadge scope="device" />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    参考 ClinMesh 第 ② 档审批模型：区分只读界面编排、受控计算/草稿写入与永久锁定的正式临床基线签批。
                  </p>
                </div>
              </div>

              <SettingsSection
                title={<h2 className="text-sm font-semibold">第 ② 档受控计算与草稿操作</h2>}
                description="可按操作粒度决定 Agent 触发时是弹出 ApprovalCard 人工逐条确认，还是自动执行。"
              >
                <SettingsCard>
                  {(
                    [
                      {
                        key: "reconstruct3d" as const,
                        label: "VTK 正式 3D 表面重建",
                        tool: "core_reconstruct_3d",
                        desc: "调用受管 Python VTK Worker 生成只读 LPS 三角网格（不改动分割掩膜）。",
                      },
                      {
                        key: "createDraft" as const,
                        label: "新建独立医学编辑草稿",
                        tool: "core_create_draft",
                        desc: "基于当前分割版本创建草稿分支用于精修，不会覆盖已认可基线。",
                      },
                      {
                        key: "runUvScript" as const,
                        label: "本地 AI 模型加载、权重下载与自动分割",
                        tool: "ai_run_local_segmentation",
                        desc: "允许 Agent 自主加载本机分割模型、按需下载权重并执行推理与 3D 重建（仅新建 AI 候选分割，绝不覆盖正式认可基线）。",
                      },
                    ] as const
                  ).map((row) => (
                    <SettingsRow
                      key={row.key}
                      anchor={row.key === "reconstruct3d" ? "approval-policies" : undefined}
                      flashing={
                        row.key === "reconstruct3d" &&
                        flashingAnchor === "approval-policies"
                      }
                      label={
                        <>
                          <span>{row.label}</span>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {row.tool}
                          </Badge>
                        </>
                      }
                      description={row.desc}
                    >
                      <div
                        data-agent-hidden=""
                        className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs"
                      >
                        {(
                          [
                            ["per-item", "逐条审批"],
                            ["auto", "免审批"],
                          ] as const
                        ).map(([mode, lbl]) => (
                          <button
                            key={mode}
                            type="button"
                            data-testid={`approval-${row.key}-${mode}`}
                            onClick={() => updateApprovalMode(row.key, mode)}
                            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                              settings.agent.approvals[row.key] === mode
                                ? "bg-selected-clay text-warm-clay shadow-2xs"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </SettingsRow>
                  ))}
                </SettingsCard>
              </SettingsSection>

              <SettingsSection
                title={<h2 className="text-sm font-semibold">高危临床基线红线（强制锁定）</h2>}
              >
                <SettingsCard>
                  <SettingsRow
                    label={
                      <>
                        <ShieldAlertIcon className="size-4 text-amber-600 dark:text-amber-400" />
                        <span>认可正式分割基线 / 审核队列裁决</span>
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <LockIcon className="size-2.5" />
                          强制锁定
                        </Badge>
                      </>
                    }
                    description="任何会推进 Approved Head 正式医学基线或签发审核裁决的操作，系统禁止配置为自动执行，始终要求原位人工签批。"
                  >
                    <Badge variant="secondary">仅限原位人工签批</Badge>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>

              <SettingsSection
                title={
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold">全平台 Agent 工具目录</h2>
                    <Badge variant="secondary" className="font-mono text-[10px]">
                      共 {STUDIO_PLATFORM_TOOL_DEFINITIONS.length} 项
                    </Badge>
                  </div>
                }
                description="以下工具实时注入到 Agent 上下文中，可在双栏 Context Inspector 中核查完整 JSON Schema。"
              >
                <div
                  className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                  data-settings-anchor="platform-tools"
                >
                  {STUDIO_PLATFORM_TOOL_DEFINITIONS.map((tool) => (
                    <div
                      key={tool.name}
                      className="rounded-xl border border-border bg-card p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 font-mono font-semibold text-warm-clay">
                          <WrenchIcon className="size-3 shrink-0" />
                          {tool.name}
                        </span>
                        <Badge
                          variant={tool.requiresApproval ? "outline" : "secondary"}
                          className="text-[10px]"
                        >
                          {tool.requiresApproval ? "需审批" : tool.domain}
                        </Badge>
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                        {tool.description}
                      </p>
                    </div>
                  ))}
                </div>
              </SettingsSection>
            </>
          ) : null}

          {/* SECTION 2B: HOSPITAL BRANDING & LOGO */}
          {activeSection === "branding" ? (
            <BrandingSettingsSection
              connection={connection}
              fetchImpl={fetchImpl}
              flashingAnchor={flashingAnchor}
            />
          ) : null}

          {/* SECTION 3: APPEARANCE & VIEWER PREFERENCES */}
          {activeSection === "appearance" ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-lg font-semibold tracking-tight">
                      外观与阅片偏好
                    </h1>
                    <SettingsScopeBadge scope="device" />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    保留静雅暖陶（Warm Atelier）配色体系，按本设备定制深浅色模式、字号、信息密度与默认阅片布局。
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-agent-confirm="将外观与阅片偏好恢复为默认设置"
                  data-testid="settings-reset-appearance-btn"
                  onClick={() => {
                    resetStudioAppearanceSettings()
                    setTheme("light")
                    setAppearanceFeedback("已恢复全部外观与阅片偏好为默认配置。")
                  }}
                >
                  <RotateCcwIcon className="size-3.5" />
                  恢复默认外观
                </Button>
              </div>

              {appearanceFeedback ? (
                <Alert>
                  <CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />
                  <AlertDescription className="text-xs">
                    {appearanceFeedback}
                  </AlertDescription>
                </Alert>
              ) : null}

              <SettingsSection title={<h2 className="text-sm font-semibold">色彩与界面比例</h2>}>
                <SettingsCard>
                  <SettingsRow
                    anchor="color-mode"
                    flashing={flashingAnchor === "color-mode"}
                    label="色彩模式"
                    description="医学影像视口底色恒定保持中性暗黑（#0f1115）以保障灰阶对比度，壳层支持浅色 / 深色 / 跟随系统。"
                  >
                    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                      {(
                        [
                          { id: "light", label: "浅色", icon: SunIcon },
                          { id: "dark", label: "深色", icon: MoonIcon },
                          { id: "system", label: "跟随系统", icon: MonitorIcon },
                        ] as const
                      ).map((opt) => {
                        const Icon = opt.icon
                        const active = theme === opt.id
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`settings-theme-${opt.id}`}
                            onClick={() => setTheme(opt.id)}
                            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                              active
                                ? "bg-selected-clay text-warm-clay shadow-2xs"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            <Icon className="size-3.5" />
                            <span>{opt.label}</span>
                          </button>
                        )
                      })}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    anchor="font-density"
                    flashing={flashingAnchor === "font-density"}
                    label="界面基准字号"
                    description="调整工作台与检查面板的文字缩放比例（13px–16px）。"
                  >
                    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                      {([13, 14, 15, 16] as const satisfies readonly StudioFontSizePx[]).map(
                        (px) => (
                          <button
                            key={px}
                            type="button"
                            data-testid={`settings-fontsize-${px}`}
                            onClick={() =>
                              updateStudioAppearanceSettings({ fontSizePx: px })
                            }
                            className={`rounded-md px-2.5 py-1 font-mono text-xs font-medium transition-colors ${
                              settings.appearance.fontSizePx === px
                                ? "bg-selected-clay text-warm-clay shadow-2xs"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {px}px
                          </button>
                        ),
                      )}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    label="左侧主导航栏默认形态"
                    description="可在完整文字侧栏（228px）与紧凑图标轨（60px）之间切换。"
                  >
                    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                      {(
                        [
                          [false, "展开文字侧栏"],
                          [true, "紧凑图标轨"],
                        ] as const
                      ).map(([collapsedVal, lbl]) => (
                        <button
                          key={String(collapsedVal)}
                          type="button"
                          onClick={() => onToggleSidebarDefault(collapsedVal)}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            sidebarCollapsed === collapsedVal
                              ? "bg-selected-clay text-warm-clay shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    label="减弱界面动效（无障碍）"
                    description="关闭过渡动画与脉冲动效，适合高帧率阅片或对动态敏感的用户。"
                  >
                    <SettingsSwitch
                      checked={settings.appearance.reducedMotion}
                      ariaLabel="减弱界面动效"
                      testId="settings-switch-reduced-motion"
                      onCheckedChange={(checked) =>
                        updateStudioAppearanceSettings({
                          reducedMotion: checked,
                        })
                      }
                    />
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>

              <SettingsSection title={<h2 className="text-sm font-semibold">阅片默认行为</h2>}>
                <SettingsCard>
                  <SettingsRow
                    anchor="viewer-defaults"
                    flashing={flashingAnchor === "viewer-defaults"}
                    label="打开检查时的默认挂片布局"
                    description="新打开一项影像检查时自动应用的默认视口网格。"
                  >
                    <div className="inline-flex flex-wrap rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                      {(
                        [
                          ["2x2", "2×2 MPR+3D"],
                          ["1+2", "1+2 主次"],
                          ["refine", "单层精修"],
                          ["3d-full", "3D 全屏"],
                        ] as const satisfies readonly [
                          Exclude<StudyHangingLayout, "focus">,
                          string,
                        ][]
                      ).map(([id, lbl]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() =>
                            updateStudioAppearanceSettings({
                              defaultHangingLayout: id,
                            })
                          }
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            settings.appearance.defaultHangingLayout === id
                              ? "bg-selected-clay text-warm-clay shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    label="默认分割掩膜叠加样式"
                    description="推荐使用纯轮廓（Contour）优先模式，既标示病灶边界又不遮挡内部 CT 纹理。"
                  >
                    <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                      {(
                        [
                          ["contour", "纯轮廓（推荐）"],
                          ["both", "填充 + 轮廓"],
                          ["fill", "仅填充"],
                        ] as const satisfies readonly [
                          MprOverlayRenderMode,
                          string,
                        ][]
                      ).map(([id, lbl]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() =>
                            updateStudioAppearanceSettings({
                              defaultOverlayMode: id,
                            })
                          }
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            settings.appearance.defaultOverlayMode === id
                              ? "bg-selected-clay text-warm-clay shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            </>
          ) : null}

          {/* SECTION 4: KEYBOARD SHORTCUTS & CLINICAL GUARDRAILS */}
          {activeSection === "shortcuts" ? (
            <>
              <div className="flex flex-wrap items-center gap-2.5 border-b border-border pb-4">
                <h1 className="text-lg font-semibold tracking-tight">
                  快捷键与安全护栏
                </h1>
                <SettingsScopeBadge scope="device" />
              </div>

              <SettingsSection
                title={<h2 className="text-sm font-semibold">全局工作台导航</h2>}
                description="在文本输入框编辑或中文输入法组合态下自动防误触。"
              >
                <SettingsCard>
                  {(
                    [
                      {
                        label: "全局搜索授权项目与检查",
                        desc: "快速跳转到任意已授权项目、检查或最近浏览切层。",
                        keys: ["Ctrl", "K"],
                      },
                      {
                        label: "打开设置中心",
                        desc: "直达模型服务商（Codex / Claude / Pi）、审批策略与外观配置。",
                        keys: ["Ctrl", ","],
                      },
                      {
                        label: "展开 / 收起右侧 AI 助手",
                        desc: "随时唤出 ClinMesh 风格右侧智能体与双栏上下文检查器。",
                        keys: ["Ctrl", "."],
                      },
                      {
                        label: "展开 / 折叠左侧主导航栏",
                        desc: "在 60px 图标轨与 228px 完整导航栏间切换。",
                        keys: ["Ctrl", "B"],
                      },
                      {
                        label: "快速切换浅色 / 深色模式",
                        desc: "非输入焦点状态下按 D 键即时切换。",
                        keys: ["D"],
                      },
                    ] as const
                  ).map((row, idx) => (
                    <SettingsRow
                      key={row.label}
                      anchor={idx === 0 ? "global-shortcuts" : undefined}
                      flashing={idx === 0 && flashingAnchor === "global-shortcuts"}
                      label={row.label}
                      description={row.desc}
                    >
                      <div className="inline-flex items-center gap-1">
                        {row.keys.map((k) => (
                          <kbd
                            key={k}
                            className="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] font-medium text-foreground"
                          >
                            {k}
                          </kbd>
                        ))}
                      </div>
                    </SettingsRow>
                  ))}
                </SettingsCard>
              </SettingsSection>

              <SettingsSection title={<h2 className="text-sm font-semibold">阅片与掩膜精修工具</h2>}>
                <SettingsCard>
                  {(
                    [
                      { label: "画笔涂抹工具", keys: ["B"] },
                      { label: "擦除工具", keys: ["E"] },
                      { label: "轮廓闭合绘制", keys: ["C"] },
                      { label: "剪切移除 / 剪切保留", keys: ["X", "/", "K"] },
                      { label: "撤销 / 重做掩膜编辑", keys: ["Ctrl", "Z", "/", "Y"] },
                      { label: "切层浏览 / 右键拖动调窗", keys: ["滚轮", "/", "右键拖拽"] },
                    ] as const
                  ).map((row) => (
                    <SettingsRow key={row.label} label={row.label}>
                      <div className="inline-flex items-center gap-1">
                        {row.keys.map((k, i) =>
                          k === "/" ? (
                            <span
                              key={`${k}-${i}`}
                              className="px-0.5 text-xs text-muted-foreground"
                            >
                              /
                            </span>
                          ) : (
                            <kbd
                              key={`${k}-${i}`}
                              className="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] font-medium text-foreground"
                            >
                              {k}
                            </kbd>
                          ),
                        )}
                      </div>
                    </SettingsRow>
                  ))}
                </SettingsCard>
              </SettingsSection>

              <SettingsSection title={<h2 className="text-sm font-semibold">医学数据安全边界</h2>}>
                <SettingsCard>
                  <SettingsRow
                    label={
                      <>
                        <ShieldAlertIcon className="size-4 text-amber-600 dark:text-amber-400" />
                        <span>正式医学修订提交防误触保护</span>
                        <Badge variant="outline">强制锁定</Badge>
                      </>
                    }
                    description="提交草稿审核、批准推进 Approved Head 或删除项目包等正式写操作禁止绑定无确认单键快捷键。"
                  >
                    <Badge variant="secondary">仅允许显式人工确认</Badge>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            </>
          ) : null}

          {/* SECTION 5: CORE CONNECTION & WORKSPACE */}
          {activeSection === "core-connection" ? (
            <>
              <div className="flex flex-wrap items-center gap-2.5 border-b border-border pb-4">
                <h1 className="text-lg font-semibold tracking-tight">
                  Core 服务与工作空间
                </h1>
                <SettingsScopeBadge scope="workspace" />
              </div>

              <SettingsSection title={<h2 className="text-sm font-semibold">本地 Core 权威服务状态</h2>}>
                <SettingsCard>
                  <SettingsRow
                    anchor="core-service-status"
                    flashing={flashingAnchor === "core-service-status"}
                    label="Core 服务地址"
                    description="默认仅绑定本机回环地址（127.0.0.1），保障本地临床数据与空间计算隐私。"
                  >
                    <code className="rounded-md border border-border bg-muted px-2.5 py-1 font-mono text-xs">
                      {connection.baseUrl || "同源代理 (/v1)"}
                    </code>
                  </SettingsRow>

                  <SettingsRow
                    label="当前 Workspace"
                    description={
                      snapshot
                        ? `已授权 ${snapshot.projects.length} 个项目 · ${snapshot.allStudies.length} 项影像检查`
                        : "尚未加载工作空间快照"
                    }
                  >
                    <Badge variant="secondary" className="font-mono text-xs">
                      {snapshot?.workspaceId || connection.workspaceId || "未连接"}
                    </Badge>
                  </SettingsRow>

                  <SettingsRow
                    label="受管 Python 空间 Worker（VTK / SimpleITK）"
                    description="负责 DICOM / NIfTI 几何解码、掩膜定量体积统计与 VTK Flying Edges 3D 重建。"
                  >
                    <Badge
                      variant={
                        snapshot?.health?.data.worker.status === "ok"
                          ? "secondary"
                          : "destructive"
                      }
                    >
                      {snapshot?.health?.data.worker.status === "ok"
                        ? "运行正常 (ok)"
                        : (snapshot?.health?.data.worker.status ?? "未知")}
                    </Badge>
                  </SettingsRow>

                  <div className="flex flex-wrap items-center gap-2 px-4 py-3.5">
                    <Button
                      type="button"
                      size="sm"
                      onClick={onOpenConnectionDialog}
                    >
                      <ServerIcon className="size-3.5" />
                      修改 Core 连接与凭据
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={onRefreshWorkspace}
                    >
                      <RefreshCwIcon className="size-3.5" />
                      刷新工作空间
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={onOpenCasesDirectory}
                    >
                      <TerminalIcon className="size-3.5" />
                      前往研究目录与案例包
                    </Button>
                  </div>
                </SettingsCard>
              </SettingsSection>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}
