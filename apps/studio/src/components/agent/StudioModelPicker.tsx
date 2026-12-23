import * as React from "react"
import {
  CheckIcon,
  ChevronDownIcon,
  CpuIcon,
  FlaskConicalIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TerminalIcon,
} from "lucide-react"
import type {
  LlmCatalogModel,
  LlmLocalProviderSummary,
  LlmReasoningEffort,
} from "@medical-spatial/contracts"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  updateStudioAgentSettings,
  useStudioSettings,
} from "@/lib/studio-settings-store"

function formatContextCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

function clampReasoningForModel(
  current: LlmReasoningEffort,
  model: LlmCatalogModel,
): LlmReasoningEffort {
  if (!model.reasoning) return "off"
  if (model.supportedThinkingLevels.includes(current)) return current
  if (
    model.defaultThinkingLevel &&
    model.supportedThinkingLevels.includes(model.defaultThinkingLevel)
  ) {
    return model.defaultThinkingLevel
  }
  if (model.supportedThinkingLevels.includes("medium")) return "medium"
  return model.supportedThinkingLevels.find((l) => l !== "off") ?? "off"
}

export interface StudioModelPickerProps {
  readonly localProviders: readonly LlmLocalProviderSummary[]
  readonly refreshing: boolean
  readonly onRefresh: () => void
  readonly onOpenSettings: () => void
}

/**
 * ClinMesh-parity searchable inline Model Selector Popover for the Agent Composer.
 * Lets users browse & filter 80+ models across local Codex / Claude / Pi CLI providers,
 * BYOK, and deterministic Local Tools right from the composer footer.
 */
export function StudioModelPicker({
  localProviders,
  refreshing,
  onRefresh,
  onOpenSettings,
}: StudioModelPickerProps) {
  const settings = useStudioSettings()
  const agent = settings.agent
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const containerRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  const totalLocalModels = localProviders.reduce(
    (sum, p) => sum + p.models.length,
    0,
  )

  const filteredProviders = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return localProviders
    const out: LlmLocalProviderSummary[] = []
    for (const provider of localProviders) {
      const providerMatches =
        provider.displayName.toLowerCase().includes(q) ||
        provider.source.toLowerCase().includes(q) ||
        provider.providerKey.toLowerCase().includes(q) ||
        (provider.baseUrlHost?.toLowerCase().includes(q) ?? false)
      const matchedModels = providerMatches
        ? provider.models
        : provider.models.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q),
          )
      if (matchedModels.length > 0) {
        out.push({ ...provider, models: matchedModels })
      }
    }
    return out
  }, [localProviders, query])

  const activeProviderObj = agent.localProviderId
    ? localProviders.find((p) => p.id === agent.localProviderId) ?? null
    : null
  const activeModelObj =
    activeProviderObj?.models.find((m) => m.id === agent.modelId) ?? null

  const triggerLabel =
    agent.mode === "local-tools"
      ? "本地编排"
      : agent.mode === "mock"
        ? "Mock"
        : activeModelObj?.name ?? agent.modelId

  const selectLocalModel = (
    provider: LlmLocalProviderSummary,
    model: LlmCatalogModel,
  ) => {
    updateStudioAgentSettings({
      mode: "local-cli",
      localProviderId: provider.id,
      localProviderLabel: provider.displayName,
      localProviderSource: provider.source,
      modelId: model.id,
      reasoningEffort: clampReasoningForModel(agent.reasoningEffort, model),
    })
    setOpen(false)
    setQuery("")
  }

  return (
    <div ref={containerRef}>
      <button
        type="button"
        data-testid="studio-model-picker-trigger"
        aria-expanded={open}
        title={`切换模型（当前：${triggerLabel}）`}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-6 max-w-[112px] items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 text-[10.5px] text-foreground transition-colors hover:bg-muted"
      >
        {agent.mode === "local-cli" ? (
          <TerminalIcon className="size-3 shrink-0 text-warm-clay" />
        ) : agent.mode === "byok" ? (
          <CpuIcon className="size-3 shrink-0 text-warm-clay" />
        ) : agent.mode === "mock" ? (
          <FlaskConicalIcon className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ShieldCheckIcon className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
        )}
        <span className="truncate font-mono">{triggerLabel}</span>
        <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
      </button>

      {open ? (
        <div
          data-testid="studio-model-picker-popover"
          className="absolute inset-x-0 bottom-full z-50 mb-2 w-full max-w-[380px] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">
                切换模型与服务商
              </div>
              <div className="text-[10.5px] text-muted-foreground">
                {localProviders.length > 0
                  ? `已发现 ${localProviders.length} 个本地 CLI（${totalLocalModels} 个模型）`
                  : "支持本地 Codex / Claude / Pi、BYOK 与零网络编排"}
              </div>
            </div>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={refreshing}
              title="重新扫描本地 ~/.codex / ~/.claude / ~/.pi"
              onClick={onRefresh}
            >
              <RefreshCwIcon
                className={refreshing ? "size-3 animate-spin" : "size-3"}
              />
            </Button>
          </div>

          {totalLocalModels > 4 ? (
            <div className="border-b border-border px-2.5 py-2">
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute top-2 left-2 size-3 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="筛选模型或 codex / claude / pi…"
                  data-testid="studio-model-filter-input"
                  className="h-7 pl-7 text-xs"
                />
              </div>
            </div>
          ) : null}

          <div className="max-h-72 overflow-y-auto p-1.5">
            {filteredProviders.map((provider) => (
              <div className="mb-2 last:mb-0" key={provider.id}>
                <div className="flex items-center justify-between gap-1.5 px-2 py-1 text-[10.5px] text-muted-foreground">
                  <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                    <Badge
                      variant="secondary"
                      className="h-4 px-1 font-mono text-[9.5px] uppercase"
                    >
                      {provider.source}
                    </Badge>
                    <span className="truncate">{provider.displayName}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[9.5px]">
                    {provider.authReady
                      ? (provider.baseUrlHost ?? provider.api)
                      : "缺凭证"}
                  </span>
                </div>

                <div className="space-y-0.5">
                  {provider.models.map((model) => {
                    const isSelected =
                      agent.mode === "local-cli" &&
                      agent.localProviderId === provider.id &&
                      agent.modelId === model.id
                    return (
                      <button
                        key={`${provider.id}:${model.id}`}
                        type="button"
                        disabled={!provider.authReady}
                        onClick={() => selectLocalModel(provider, model)}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors disabled:opacity-45 ${
                          isSelected
                            ? "bg-selected-clay font-semibold text-warm-clay"
                            : "hover:bg-muted"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1 truncate">
                            <span className="truncate">{model.name}</span>
                            {model.reasoning ? (
                              <SparklesIcon className="size-2.5 shrink-0 text-sky-500" />
                            ) : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span className="font-mono text-[9.5px] text-muted-foreground">
                            {formatContextCompact(model.contextWindow)}
                          </span>
                          {isSelected ? (
                            <CheckIcon className="size-3 text-warm-clay" />
                          ) : null}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}

            {/* Quick Mode Switches */}
            <div className="mt-2 space-y-0.5 border-t border-border pt-2">
              <button
                type="button"
                onClick={() => {
                  updateStudioAgentSettings({ mode: "local-tools" })
                  setOpen(false)
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[11px] ${
                  agent.mode === "local-tools"
                    ? "bg-selected-clay font-semibold text-warm-clay"
                    : "hover:bg-muted"
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <ShieldCheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>本地零网络平台编排</span>
                </span>
                {agent.mode === "local-tools" ? (
                  <CheckIcon className="size-3" />
                ) : null}
              </button>

              <button
                type="button"
                onClick={() => {
                  updateStudioAgentSettings({ mode: "byok" })
                  setOpen(false)
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[11px] ${
                  agent.mode === "byok"
                    ? "bg-selected-clay font-semibold text-warm-clay"
                    : "hover:bg-muted"
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <CpuIcon className="size-3.5 text-warm-clay" />
                  <span>BYOK / Ollama ({agent.byokProvider})</span>
                </span>
                {agent.mode === "byok" ? (
                  <CheckIcon className="size-3" />
                ) : null}
              </button>
            </div>
          </div>

          <div className="border-t border-border bg-muted/30 p-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setOpen(false)
                onOpenSettings()
              }}
              className="w-full justify-start text-xs text-muted-foreground hover:text-foreground"
            >
              <SettingsIcon className="size-3" />
              打开设置中心管理服务商、密钥与连接测试
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
