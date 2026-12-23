import * as React from "react"
import {
  BrainCircuitIcon,
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
} from "lucide-react"
import type {
  LlmCatalogModel,
  LlmReasoningEffort,
  LlmThinkingMode,
} from "@medical-spatial/contracts"
import {
  updateStudioAgentSettings,
  useStudioSettings,
  type StudioReasoningDisplayMode,
} from "@/lib/studio-settings-store"
import { StudioEffortSlider } from "./StudioEffortSlider"

export const THINKING_LEVEL_META: ReadonlyArray<{
  readonly value: LlmReasoningEffort
  readonly short: string
  readonly desc: string
}> = [
  { value: "off", short: "关", desc: "关闭扩展思考，直接快速回复" },
  { value: "minimal", short: "极简", desc: "轻量检查与快速核对" },
  { value: "low", short: "低", desc: "低开销推理，适合常规阅片问答" },
  { value: "medium", short: "中", desc: "均衡影像分析与响应速度" },
  { value: "high", short: "高", desc: "深入鉴别诊断与多步空间推演" },
  { value: "xhigh", short: "极高", desc: "复杂疑难病灶深度推演" },
  { value: "max", short: "最大", desc: "无上限深度思考（需模型支持）" },
]

export const THINKING_MODE_META: ReadonlyArray<{
  readonly value: LlmThinkingMode
  readonly label: string
  readonly short: string
  readonly desc: string
}> = [
  {
    value: "auto",
    label: "自动 (Auto)",
    short: "自动",
    desc: "按模型特性自动选用自适应或原生推理",
  },
  {
    value: "adaptive",
    label: "自适应 (Adaptive)",
    short: "自适应",
    desc: "由模型按问题复杂度动态分配思考深度",
  },
  {
    value: "budget",
    label: "预算 (Budget)",
    short: "预算",
    desc: "按固定 Token 预算启用扩展思考",
  },
]

export function getThinkingEffortShortLabel(level: LlmReasoningEffort): string {
  return THINKING_LEVEL_META.find((l) => l.value === level)?.short ?? level
}

export function getThinkingModeShortLabel(mode: LlmThinkingMode): string {
  return THINKING_MODE_META.find((m) => m.value === mode)?.short ?? mode
}

export interface StudioThinkingPickerProps {
  readonly activeModel?: LlmCatalogModel | null
}

/**
 * ClinMesh-style click-to-switch Thinking Effort (Luminous Radiation Slider +
 * clickable ticks), Thinking Mode (Auto / Adaptive / Budget), and Reasoning
 * Display Mode (Stepped / Full / Fold) popover for the Agent Composer.
 */
export function StudioThinkingPicker({ activeModel }: StudioThinkingPickerProps) {
  const settings = useStudioSettings()
  const agent = settings.agent
  const [open, setOpen] = React.useState(false)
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

  const supportedLevels: readonly LlmReasoningEffort[] = activeModel
    ? activeModel.supportedThinkingLevels
    : ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
  const modelSupportsReasoning = activeModel ? activeModel.reasoning : true

  const effectiveLevels = React.useMemo(() => {
    const matched = THINKING_LEVEL_META.filter((item) =>
      supportedLevels.includes(item.value),
    )
    return matched.length > 0 ? matched : [THINKING_LEVEL_META[0]!]
  }, [supportedLevels])

  const sliderLevels = React.useMemo(
    () =>
      effectiveLevels.map((item) => ({
        value: item.value,
        label: item.short,
        description: item.desc,
      })),
    [effectiveLevels],
  )

  const currentEffort = agent.reasoningEffort
  const currentMode = agent.thinkingMode
  const currentIndex = Math.max(
    0,
    effectiveLevels.findIndex((item) => item.value === currentEffort),
  )
  const currentDef = effectiveLevels[currentIndex] ?? effectiveLevels[0]!
  const effortLabel = getThinkingEffortShortLabel(currentEffort)
  const modeLabel = getThinkingModeShortLabel(currentMode)

  const pillText =
    currentEffort === "off"
      ? "思考:关"
      : currentMode === "auto"
        ? `思考:${effortLabel}`
        : `${effortLabel}·${modeLabel}`

  return (
    <div ref={containerRef}>
      <button
        type="button"
        data-testid="studio-thinking-picker-trigger"
        data-active={currentEffort !== "off" ? "true" : "false"}
        aria-expanded={open}
        aria-label={`切换思考强度与模式（当前：${effortLabel} · ${modeLabel}）`}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[10.5px] transition-colors ${
          currentEffort !== "off"
            ? "border-brand-clay/45 bg-selected-clay/70 font-medium text-warm-clay hover:bg-selected-clay"
            : "border-border bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground"
        }`}
      >
        <BrainCircuitIcon className="size-3 shrink-0" aria-hidden="true" />
        <span className="whitespace-nowrap">{pillText}</span>
        <ChevronDownIcon className="size-3 shrink-0 opacity-70" aria-hidden="true" />
      </button>

      {open ? (
        <div
          data-testid="studio-thinking-picker-popover"
          className="absolute inset-x-0 bottom-full z-50 mb-2 w-full max-w-[380px] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
        >
          {/* Luminous Radiation Effort Slider */}
          <div className="space-y-2.5 border-b border-border px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="text-xs font-semibold text-foreground">
                  思考强度
                </span>
                {!modelSupportsReasoning ? (
                  <span className="truncate text-[10.5px] text-muted-foreground">
                    （当前模型未报告推理）
                  </span>
                ) : null}
              </div>
              <span
                className="shrink-0 font-mono text-xs font-semibold text-sky-600 tabular-nums dark:text-sky-400"
                data-testid="studio-thinking-current-label"
              >
                {currentDef.short}
              </span>
            </div>

            {effectiveLevels.length > 1 ? (
              <div className="py-0.5">
                <StudioEffortSlider
                  ariaLabel="思考强度滑块"
                  levels={sliderLevels}
                  valueIndex={currentIndex}
                  testId="composer-thinking-slider"
                  onValueIndexChange={(idx) => {
                    const target = effectiveLevels[idx]
                    if (target) {
                      updateStudioAgentSettings({
                        reasoningEffort: target.value,
                      })
                    }
                  }}
                />
              </div>
            ) : (
              <div className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-center text-[11px] text-muted-foreground">
                当前模型未提供思考强度档位
              </div>
            )}

            <div
              className="grid gap-0.5"
              style={{
                gridTemplateColumns: `repeat(${effectiveLevels.length}, minmax(0, 1fr))`,
              }}
            >
              {effectiveLevels.map((item) => {
                const selected = currentEffort === item.value
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={selected}
                    data-testid={`studio-thinking-level-${item.value}`}
                    title={item.desc}
                    onClick={() =>
                      updateStudioAgentSettings({ reasoningEffort: item.value })
                    }
                    className={`h-6 rounded-md px-0.5 text-[11px] transition-colors ${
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

            <p className="text-[11px] leading-snug text-muted-foreground">
              {currentDef.desc}
            </p>
          </div>

          {/* Thinking Mode */}
          <div className="border-b border-border p-2">
            <div className="mb-1 px-1.5 text-[10.5px] font-medium text-muted-foreground">
              思考模式 (Mode)
            </div>
            <div className="space-y-0.5">
              {THINKING_MODE_META.map((mode) => {
                const selected = currentMode === mode.value
                return (
                  <button
                    key={mode.value}
                    type="button"
                    disabled={currentEffort === "off"}
                    aria-pressed={selected}
                    onClick={() =>
                      updateStudioAgentSettings({ thinkingMode: mode.value })
                    }
                    className={`flex w-full flex-col items-start gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-45 ${
                      selected
                        ? "bg-selected-clay/75 text-foreground"
                        : "hover:bg-muted"
                    }`}
                  >
                    <span className="flex w-full items-center justify-between gap-2 text-xs font-medium">
                      <span>{mode.label}</span>
                      {selected ? (
                        <CheckIcon className="size-3 text-warm-clay" />
                      ) : null}
                    </span>
                    <span className="text-[10.5px] leading-snug text-muted-foreground">
                      {mode.desc}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Reasoning Display Mode + Show Live Thinking */}
          <div className="space-y-2 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                思考过程呈现
              </span>
              <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5 text-[10.5px]">
                {(
                  [
                    ["stepped", "两行步进"],
                    ["continuous", "展开"],
                    ["collapsed", "折叠"],
                  ] as const satisfies readonly [
                    StudioReasoningDisplayMode,
                    string,
                  ][]
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() =>
                      updateStudioAgentSettings({ reasoningDisplay: val })
                    }
                    className={`rounded px-2 py-0.5 transition-colors ${
                      agent.reasoningDisplay === val
                        ? "bg-selected-clay font-semibold text-warm-clay"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
              <span className="flex items-center gap-1.5 text-foreground">
                <EyeIcon className="size-3.5 text-muted-foreground" />
                生成时显示实时思考
              </span>
              <input
                type="checkbox"
                checked={agent.showLiveThinking}
                onChange={(e) =>
                  updateStudioAgentSettings({
                    showLiveThinking: e.target.checked,
                  })
                }
                className="accent-brand-clay"
              />
            </label>
          </div>
        </div>
      ) : null}
    </div>
  )
}
