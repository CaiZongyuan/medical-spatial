import * as React from "react"
import type {
  LlmByokProviderKind,
  LlmLocalProviderSource,
  LlmReasoningEffort,
  LlmRuntimeMode,
  LlmThinkingMode,
} from "@medical-spatial/contracts"
import type { MprOverlayRenderMode } from "@/components/MedicalMprViewport"
import type { StudyHangingLayout } from "@/lib/studio-agent-orchestration"

const STORAGE_KEY = "ms-studio-settings:v1"
const LEGACY_PREFS_KEY = "ms-studio-agent-llm-prefs-v1"
const CHANGE_EVENT = "ms-studio:settings-change"

export type StudioAgentApprovalMode = "per-item" | "auto"
export type StudioReasoningDisplayMode = "stepped" | "continuous" | "collapsed"
export type StudioFontSizePx = 13 | 14 | 15 | 16
export type StudioUiDensity = "comfortable" | "compact"

export interface StudioAgentSettings {
  readonly mode: LlmRuntimeMode
  readonly localProviderId: string | null
  readonly localProviderLabel: string | null
  readonly localProviderSource: LlmLocalProviderSource | null
  readonly byokProvider: LlmByokProviderKind
  readonly baseUrl: string
  readonly modelId: string
  readonly reasoningEffort: LlmReasoningEffort
  readonly thinkingMode: LlmThinkingMode
  readonly reasoningDisplay: StudioReasoningDisplayMode
  readonly showLiveThinking: boolean
  readonly autoAttachSliceVision: boolean
  readonly autoCompact: boolean
  readonly agentPresenceEffects: boolean
  readonly approvals: {
    readonly reconstruct3d: StudioAgentApprovalMode
    readonly createDraft: StudioAgentApprovalMode
    readonly runUvScript: StudioAgentApprovalMode
  }
}

export interface StudioAppearanceSettings {
  readonly fontSizePx: StudioFontSizePx
  readonly density: StudioUiDensity
  readonly reducedMotion: boolean
  readonly defaultHangingLayout: Exclude<StudyHangingLayout, "focus">
  readonly defaultOverlayMode: MprOverlayRenderMode
}

export interface StudioSettingsState {
  readonly schemaVersion: 1
  readonly agent: StudioAgentSettings
  readonly appearance: StudioAppearanceSettings
}

export const DEFAULT_BYOK_BASE_URLS: Readonly<Record<LlmByokProviderKind, string>> = {
  "openai-compatible": "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  ollama: "http://127.0.0.1:11434/v1",
}

export const DEFAULT_BYOK_MODELS: Readonly<Record<LlmByokProviderKind, string>> = {
  "openai-compatible": "gpt-4.1-mini",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-pro",
  ollama: "qwen3:32b",
}

export const DEFAULT_STUDIO_SETTINGS: StudioSettingsState = {
  schemaVersion: 1,
  agent: {
    mode: "local-tools",
    localProviderId: null,
    localProviderLabel: null,
    localProviderSource: null,
    byokProvider: "openai-compatible",
    baseUrl: DEFAULT_BYOK_BASE_URLS["openai-compatible"],
    modelId: DEFAULT_BYOK_MODELS["openai-compatible"],
    reasoningEffort: "medium",
    thinkingMode: "auto",
    reasoningDisplay: "stepped",
    showLiveThinking: true,
    autoAttachSliceVision: false,
    autoCompact: true,
    agentPresenceEffects: true,
    approvals: {
      reconstruct3d: "per-item",
      createDraft: "per-item",
      runUvScript: "auto",
    },
  },
  appearance: {
    fontSizePx: 14,
    density: "comfortable",
    reducedMotion: false,
    defaultHangingLayout: "2x2",
    defaultOverlayMode: "contour",
  },
}

const VALID_MODES = new Set<LlmRuntimeMode>([
  "local-tools",
  "local-cli",
  "byok",
  "mock",
])
const VALID_BYOK = new Set<LlmByokProviderKind>([
  "openai-compatible",
  "anthropic",
  "gemini",
  "ollama",
])
const VALID_REASONING = new Set<LlmReasoningEffort>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])
const VALID_THINKING_MODE = new Set<LlmThinkingMode>([
  "auto",
  "adaptive",
  "budget",
])
const VALID_LOCAL_SOURCES = new Set<LlmLocalProviderSource>([
  "pi",
  "claude",
  "codex",
])
const VALID_FONT_SIZES = new Set<StudioFontSizePx>([13, 14, 15, 16])
const VALID_HANGING = new Set<Exclude<StudyHangingLayout, "focus">>([
  "2x2",
  "1+2",
  "refine",
  "3d-full",
])
const VALID_OVERLAY = new Set<MprOverlayRenderMode>([
  "contour",
  "both",
  "fill",
])

let cachedRaw: string | null | undefined
let cachedSnapshot: StudioSettingsState = DEFAULT_STUDIO_SETTINGS

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function sanitizeState(raw: unknown): StudioSettingsState {
  if (!isRecord(raw)) return DEFAULT_STUDIO_SETTINGS
  const rawAgent = isRecord(raw.agent) ? raw.agent : {}
  const rawApp = isRecord(raw.appearance) ? raw.appearance : {}
  const rawApprovals = isRecord(rawAgent.approvals) ? rawAgent.approvals : {}

  const mode =
    typeof rawAgent.mode === "string" &&
    VALID_MODES.has(rawAgent.mode as LlmRuntimeMode)
      ? (rawAgent.mode as LlmRuntimeMode)
      : DEFAULT_STUDIO_SETTINGS.agent.mode

  const byokProvider =
    typeof rawAgent.byokProvider === "string" &&
    VALID_BYOK.has(rawAgent.byokProvider as LlmByokProviderKind)
      ? (rawAgent.byokProvider as LlmByokProviderKind)
      : DEFAULT_STUDIO_SETTINGS.agent.byokProvider

  const localProviderSource =
    typeof rawAgent.localProviderSource === "string" &&
    VALID_LOCAL_SOURCES.has(
      rawAgent.localProviderSource as LlmLocalProviderSource,
    )
      ? (rawAgent.localProviderSource as LlmLocalProviderSource)
      : null

  const reasoningEffort =
    typeof rawAgent.reasoningEffort === "string" &&
    VALID_REASONING.has(rawAgent.reasoningEffort as LlmReasoningEffort)
      ? (rawAgent.reasoningEffort as LlmReasoningEffort)
      : DEFAULT_STUDIO_SETTINGS.agent.reasoningEffort

  const thinkingMode =
    typeof rawAgent.thinkingMode === "string" &&
    VALID_THINKING_MODE.has(rawAgent.thinkingMode as LlmThinkingMode)
      ? (rawAgent.thinkingMode as LlmThinkingMode)
      : DEFAULT_STUDIO_SETTINGS.agent.thinkingMode

  const fontSizePx =
    typeof rawApp.fontSizePx === "number" &&
    VALID_FONT_SIZES.has(rawApp.fontSizePx as StudioFontSizePx)
      ? (rawApp.fontSizePx as StudioFontSizePx)
      : DEFAULT_STUDIO_SETTINGS.appearance.fontSizePx

  const density: StudioUiDensity =
    rawApp.density === "compact" ? "compact" : "comfortable"

  const defaultHangingLayout =
    typeof rawApp.defaultHangingLayout === "string" &&
    VALID_HANGING.has(
      rawApp.defaultHangingLayout as Exclude<StudyHangingLayout, "focus">,
    )
      ? (rawApp.defaultHangingLayout as Exclude<StudyHangingLayout, "focus">)
      : DEFAULT_STUDIO_SETTINGS.appearance.defaultHangingLayout

  const defaultOverlayMode =
    typeof rawApp.defaultOverlayMode === "string" &&
    VALID_OVERLAY.has(rawApp.defaultOverlayMode as MprOverlayRenderMode)
      ? (rawApp.defaultOverlayMode as MprOverlayRenderMode)
      : DEFAULT_STUDIO_SETTINGS.appearance.defaultOverlayMode

  const toApproval = (
    v: unknown,
    fallback: StudioAgentApprovalMode = "per-item",
  ): StudioAgentApprovalMode =>
    v === "auto" ? "auto" : v === "per-item" ? "per-item" : fallback

  return {
    schemaVersion: 1,
    agent: {
      mode,
      localProviderId:
        typeof rawAgent.localProviderId === "string" &&
        rawAgent.localProviderId.trim().length > 0
          ? rawAgent.localProviderId.trim().slice(0, 160)
          : null,
      localProviderLabel:
        typeof rawAgent.localProviderLabel === "string" &&
        rawAgent.localProviderLabel.trim().length > 0
          ? rawAgent.localProviderLabel.trim().slice(0, 200)
          : null,
      localProviderSource,
      byokProvider,
      baseUrl:
        typeof rawAgent.baseUrl === "string" && rawAgent.baseUrl.trim().length > 0
          ? rawAgent.baseUrl.trim().slice(0, 500)
          : DEFAULT_BYOK_BASE_URLS[byokProvider],
      modelId:
        typeof rawAgent.modelId === "string" && rawAgent.modelId.trim().length > 0
          ? rawAgent.modelId.trim().slice(0, 200)
          : DEFAULT_BYOK_MODELS[byokProvider],
      reasoningEffort,
      thinkingMode,
      reasoningDisplay:
        rawAgent.reasoningDisplay === "continuous" ||
        rawAgent.reasoningDisplay === "collapsed"
          ? rawAgent.reasoningDisplay
          : "stepped",
      showLiveThinking:
        typeof rawAgent.showLiveThinking === "boolean"
          ? rawAgent.showLiveThinking
          : DEFAULT_STUDIO_SETTINGS.agent.showLiveThinking,
      autoAttachSliceVision:
        typeof rawAgent.autoAttachSliceVision === "boolean"
          ? rawAgent.autoAttachSliceVision
          : DEFAULT_STUDIO_SETTINGS.agent.autoAttachSliceVision,
      autoCompact:
        typeof rawAgent.autoCompact === "boolean"
          ? rawAgent.autoCompact
          : DEFAULT_STUDIO_SETTINGS.agent.autoCompact,
      agentPresenceEffects:
        typeof rawAgent.agentPresenceEffects === "boolean"
          ? rawAgent.agentPresenceEffects
          : DEFAULT_STUDIO_SETTINGS.agent.agentPresenceEffects,
      approvals: {
        reconstruct3d: toApproval(rawApprovals.reconstruct3d, "per-item"),
        createDraft: toApproval(rawApprovals.createDraft, "per-item"),
        runUvScript: toApproval(rawApprovals.runUvScript, "auto"),
      },
    },
    appearance: {
      fontSizePx,
      density,
      reducedMotion: rawApp.reducedMotion === true,
      defaultHangingLayout,
      defaultOverlayMode,
    },
  }
}

function purgeLegacySecretsAndMigrate(): StudioSettingsState | null {
  if (typeof window === "undefined") return null
  try {
    const legacyRaw = window.localStorage.getItem(LEGACY_PREFS_KEY)
    if (!legacyRaw) return null
    const parsed = JSON.parse(legacyRaw) as Record<string, unknown>
    // Always remove legacy key so no plaintext apiKey remains in browser storage.
    window.localStorage.removeItem(LEGACY_PREFS_KEY)
    if (!isRecord(parsed)) return null
    const legacyProvider = parsed.provider
    const migrated: StudioSettingsState = {
      ...DEFAULT_STUDIO_SETTINGS,
      agent: {
        ...DEFAULT_STUDIO_SETTINGS.agent,
        mode:
          legacyProvider === "ollama" || legacyProvider === "openai-compat"
            ? "byok"
            : "local-tools",
        byokProvider:
          legacyProvider === "ollama" ? "ollama" : "openai-compatible",
        baseUrl:
          typeof parsed.baseUrl === "string" && parsed.baseUrl.trim().length > 0
            ? parsed.baseUrl.trim()
            : DEFAULT_BYOK_BASE_URLS[
                legacyProvider === "ollama" ? "ollama" : "openai-compatible"
              ],
        modelId:
          typeof parsed.model === "string" && parsed.model.trim().length > 0
            ? parsed.model.trim()
            : DEFAULT_BYOK_MODELS["openai-compatible"],
        showLiveThinking:
          typeof parsed.showLiveThinking === "boolean"
            ? parsed.showLiveThinking
            : true,
        autoCompact:
          typeof parsed.autoCompact === "boolean" ? parsed.autoCompact : true,
      },
    }
    const serialized = JSON.stringify(migrated)
    window.localStorage.setItem(STORAGE_KEY, serialized)
    cachedRaw = serialized
    cachedSnapshot = migrated
    return migrated
  } catch {
    return null
  }
}

export function readStudioSettings(): StudioSettingsState {
  if (typeof window === "undefined") return DEFAULT_STUDIO_SETTINGS
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw === cachedRaw && raw !== null) return cachedSnapshot
    if (raw === null) {
      const migrated = purgeLegacySecretsAndMigrate()
      if (migrated) return migrated
      cachedRaw = null
      cachedSnapshot = DEFAULT_STUDIO_SETTINGS
      return cachedSnapshot
    }
    const parsed: unknown = JSON.parse(raw)
    const sanitized = sanitizeState(parsed)
    // Strip any accidental secret fields if someone injected them.
    const serialized = JSON.stringify(sanitized)
    if (serialized !== raw) {
      window.localStorage.setItem(STORAGE_KEY, serialized)
    }
    cachedRaw = serialized
    cachedSnapshot = sanitized
    return sanitized
  } catch {
    return DEFAULT_STUDIO_SETTINGS
  }
}

export function writeStudioSettings(next: StudioSettingsState): StudioSettingsState {
  const sanitized = sanitizeState(next)
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(sanitized)
      window.localStorage.setItem(STORAGE_KEY, serialized)
      cachedRaw = serialized
      cachedSnapshot = sanitized
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
    } catch {
      cachedSnapshot = sanitized
    }
  } else {
    cachedSnapshot = sanitized
  }
  return sanitized
}

export function updateStudioSettings(
  updater: (current: StudioSettingsState) => StudioSettingsState,
): StudioSettingsState {
  return writeStudioSettings(updater(readStudioSettings()))
}

export function updateStudioAgentSettings(
  patch: Partial<StudioAgentSettings>,
): StudioSettingsState {
  return updateStudioSettings((current) => ({
    ...current,
    agent: {
      ...current.agent,
      ...patch,
    },
  }))
}

export function updateStudioAppearanceSettings(
  patch: Partial<StudioAppearanceSettings>,
): StudioSettingsState {
  return updateStudioSettings((current) => ({
    ...current,
    appearance: {
      ...current.appearance,
      ...patch,
    },
  }))
}

export function resetStudioAppearanceSettings(): StudioSettingsState {
  return updateStudioSettings((current) => ({
    ...current,
    appearance: DEFAULT_STUDIO_SETTINGS.appearance,
  }))
}

function subscribeStudioSettings(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) {
      cachedRaw = undefined
      listener()
    }
  }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener)
    window.removeEventListener("storage", onStorage)
  }
}

export function useStudioSettings(): StudioSettingsState {
  return React.useSyncExternalStore(
    subscribeStudioSettings,
    readStudioSettings,
    () => DEFAULT_STUDIO_SETTINGS,
  )
}

export function formatActiveAgentEngineBadge(
  agent: StudioAgentSettings,
): string {
  if (agent.mode === "local-cli" && agent.localProviderId) {
    return agent.localProviderLabel ?? agent.localProviderId
  }
  if (agent.mode === "byok") {
    if (agent.byokProvider === "ollama") return `Ollama · ${agent.modelId}`
    return `${agent.byokProvider} · ${agent.modelId}`
  }
  if (agent.mode === "mock") {
    return "Mock 确定性模式"
  }
  return "本地平台编排"
}
