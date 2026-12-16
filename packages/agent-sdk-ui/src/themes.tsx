import * as React from "react"

export interface AssistantThemeTokens {
  readonly id: string
  readonly displayName: string
  readonly colorScheme: "light" | "dark"
  readonly background: string
  readonly surface: string
  readonly surfaceMuted: string
  readonly foreground: string
  readonly foregroundMuted: string
  readonly border: string
  readonly accent: string
  readonly accentForeground: string
  readonly accentSoft: string
  readonly accentBorder: string
  readonly danger: string
  readonly dangerSoft: string
  readonly dangerBorder: string
  readonly warning: string
  readonly warningSoft: string
  readonly warningBorder: string
  readonly success: string
  readonly successSoft: string
  readonly successBorder: string
  readonly info: string
  readonly infoSoft: string
  readonly infoBorder: string
  readonly radius: string
  readonly fontSans: string
  readonly fontMono: string
  readonly shadow: string
}

/**
 * Host 1 Preset: Medical Spatial Studio — "静雅暖陶" warm-atelier / clay palette (light).
 */
export const STUDIO_WARM_ATELIER_THEME: AssistantThemeTokens = {
  id: "studio-warm-atelier",
  displayName: "Medical Spatial Studio · 静雅暖陶 (clay)",
  colorScheme: "light",
  background: "#faf7f5",
  surface: "#ffffff",
  surfaceMuted: "#f6f2ef",
  foreground: "#161616",
  foregroundMuted: "#6d6769",
  border: "#e6dcd6",
  accent: "#d97757",
  accentForeground: "#ffffff",
  accentSoft: "#fff0eb",
  accentBorder: "#d97757",
  danger: "#c43d2d",
  dangerSoft: "#fef2f2",
  dangerBorder: "#f1b5ae",
  warning: "#9a4b13",
  warningSoft: "#fff7ed",
  warningBorder: "#f2c396",
  success: "#2e6f4e",
  successSoft: "#ecfdf5",
  successBorder: "#9cd3b7",
  info: "#1d5b82",
  infoSoft: "#eff8ff",
  infoBorder: "#9ec9e6",
  radius: "10px",
  fontSans:
    '"Geist Variable", "Inter", "Microsoft YaHei UI", system-ui, sans-serif',
  fontMono:
    '"JetBrains Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, monospace',
  shadow: "0 4px 18px rgb(20 20 19 / 6%), 0 1px 3px rgb(20 20 19 / 4%)",
}

/**
 * Host 1 Dark Preset: Medical Spatial Studio — warm-atelier / clay dark palette.
 */
export const STUDIO_WARM_ATELIER_DARK_THEME: AssistantThemeTokens = {
  id: "studio-warm-atelier-dark",
  displayName: "Medical Spatial Studio · 静雅暖陶深色 (clay-dark)",
  colorScheme: "dark",
  background: "#131313",
  surface: "#191919",
  surfaceMuted: "#252525",
  foreground: "#fdfdfd",
  foregroundMuted: "#bab3b5",
  border: "#343434",
  accent: "#d97757",
  accentForeground: "#191919",
  accentSoft: "#45271d",
  accentBorder: "#ff9f7f",
  danger: "#ef6f5f",
  dangerSoft: "#3a1b18",
  dangerBorder: "#8c352b",
  warning: "#f5b971",
  warningSoft: "#382611",
  warningBorder: "#8a5a1f",
  success: "#5ec18f",
  successSoft: "#143324",
  successBorder: "#2d6d4e",
  info: "#7ec8f2",
  infoSoft: "#132938",
  infoBorder: "#285a7a",
  radius: "10px",
  fontSans:
    '"Geist Variable", "Inter", "Microsoft YaHei UI", system-ui, sans-serif',
  fontMono:
    '"JetBrains Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, monospace',
  shadow: "0 4px 16px rgb(0 0 0 / 35%), 0 1px 3px rgb(0 0 0 / 28%)",
}

/**
 * Host 2 Preset: ClinMesh Clinical Host — crisp slate & clinical teal HIS palette.
 */
export const CLINMESH_CLINICAL_THEME: AssistantThemeTokens = {
  id: "clinmesh-clinical",
  displayName: "ClinMesh Clinical Host · 临床青灰 (clinical-teal)",
  colorScheme: "light",
  background: "#f1f5f9",
  surface: "#ffffff",
  surfaceMuted: "#f8fafc",
  foreground: "#0f172a",
  foregroundMuted: "#475569",
  border: "#cbd5e1",
  accent: "#0f766e",
  accentForeground: "#ffffff",
  accentSoft: "#f0fdfa",
  accentBorder: "#14b8a6",
  danger: "#b91c1c",
  dangerSoft: "#fef2f2",
  dangerBorder: "#fca5a5",
  warning: "#b45309",
  warningSoft: "#fffbeb",
  warningBorder: "#fcd34d",
  success: "#15803d",
  successSoft: "#f0fdf4",
  successBorder: "#86efac",
  info: "#1d4ed8",
  infoSoft: "#eff6ff",
  infoBorder: "#93c5fd",
  radius: "8px",
  fontSans:
    '"IBM Plex Sans", "Inter", "Microsoft YaHei UI", system-ui, sans-serif',
  fontMono:
    '"IBM Plex Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, monospace',
  shadow: "0 2px 10px rgb(15 23 42 / 7%), 0 1px 2px rgb(15 23 42 / 4%)",
}

export function assistantThemeToCssVars(
  theme: AssistantThemeTokens,
): React.CSSProperties {
  return {
    "--ms-asst-bg": theme.background,
    "--ms-asst-surface": theme.surface,
    "--ms-asst-surface-muted": theme.surfaceMuted,
    "--ms-asst-fg": theme.foreground,
    "--ms-asst-fg-muted": theme.foregroundMuted,
    "--ms-asst-border": theme.border,
    "--ms-asst-accent": theme.accent,
    "--ms-asst-accent-fg": theme.accentForeground,
    "--ms-asst-accent-soft": theme.accentSoft,
    "--ms-asst-accent-border": theme.accentBorder,
    "--ms-asst-danger": theme.danger,
    "--ms-asst-danger-soft": theme.dangerSoft,
    "--ms-asst-danger-border": theme.dangerBorder,
    "--ms-asst-warning": theme.warning,
    "--ms-asst-warning-soft": theme.warningSoft,
    "--ms-asst-warning-border": theme.warningBorder,
    "--ms-asst-success": theme.success,
    "--ms-asst-success-soft": theme.successSoft,
    "--ms-asst-success-border": theme.successBorder,
    "--ms-asst-info": theme.info,
    "--ms-asst-info-soft": theme.infoSoft,
    "--ms-asst-info-border": theme.infoBorder,
    "--ms-asst-radius": theme.radius,
    "--ms-asst-font-sans": theme.fontSans,
    "--ms-asst-font-mono": theme.fontMono,
    "--ms-asst-shadow": theme.shadow,
    colorScheme: theme.colorScheme,
    fontFamily: theme.fontSans,
    color: theme.foreground,
  } as React.CSSProperties
}

export interface AssistantThemeContextValue {
  readonly theme: AssistantThemeTokens
  readonly reducedMotion: boolean
  readonly osPrefersReducedMotion: boolean
  readonly userReducedMotionOverride: boolean | null
  readonly setUserReducedMotionOverride: (value: boolean | null) => void
  readonly toggleReducedMotion: () => void
}

const AssistantThemeContext = React.createContext<AssistantThemeContextValue>({
  theme: STUDIO_WARM_ATELIER_THEME,
  reducedMotion: false,
  osPrefersReducedMotion: false,
  userReducedMotionOverride: null,
  setUserReducedMotionOverride: () => {},
  toggleReducedMotion: () => {},
})

export function useOsPrefersReducedMotion(): boolean {
  const [prefers, setPrefers] = React.useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  })

  React.useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)")
    setPrefers(media.matches)
    const onChange = (event: MediaQueryListEvent) => {
      setPrefers(event.matches)
    }
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange)
      return () => media.removeEventListener("change", onChange)
    }
    return
  }, [])

  return prefers
}

export function useAssistantTheme(): AssistantThemeContextValue {
  return React.useContext(AssistantThemeContext)
}

export interface AssistantThemeProviderProps {
  readonly theme?: AssistantThemeTokens
  readonly reducedMotionOverride?: boolean | null
  readonly onReducedMotionChange?: (reduced: boolean) => void
  readonly className?: string
  readonly style?: React.CSSProperties
  readonly testId?: string
  readonly hostId?: string
  readonly children: React.ReactNode
}

const BASE_ANIMATION_STYLE_CSS = `
@keyframes msAsstPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.ms-asst-pulse {
  animation: msAsstPulse 1.5s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .ms-asst-pulse {
    animation: none !important;
  }
}
[data-reduced-motion="true"] .ms-asst-pulse,
[data-reduced-motion="true"] * {
  animation: none !important;
  transition-duration: 0.001ms !important;
}
.ms-asst-focusable:focus-visible {
  outline: 2px solid var(--ms-asst-accent);
  outline-offset: 2px;
}
`

export function AssistantThemeProvider({
  theme = STUDIO_WARM_ATELIER_THEME,
  reducedMotionOverride,
  onReducedMotionChange,
  className,
  style,
  testId = "assistant-theme-root",
  hostId,
  children,
}: AssistantThemeProviderProps) {
  const osPrefersReducedMotion = useOsPrefersReducedMotion()
  const [internalOverride, setInternalOverride] = React.useState<
    boolean | null
  >(null)

  const effectiveOverride =
    reducedMotionOverride !== undefined
      ? reducedMotionOverride
      : internalOverride
  const reducedMotion = effectiveOverride ?? osPrefersReducedMotion

  const setUserReducedMotionOverride = React.useCallback(
    (next: boolean | null) => {
      setInternalOverride(next)
      onReducedMotionChange?.(next ?? osPrefersReducedMotion)
    },
    [onReducedMotionChange, osPrefersReducedMotion],
  )

  const toggleReducedMotion = React.useCallback(() => {
    const next = !reducedMotion
    setInternalOverride(next)
    onReducedMotionChange?.(next)
  }, [onReducedMotionChange, reducedMotion])

  const contextValue = React.useMemo<AssistantThemeContextValue>(
    () => ({
      theme,
      reducedMotion,
      osPrefersReducedMotion,
      userReducedMotionOverride: effectiveOverride,
      setUserReducedMotionOverride,
      toggleReducedMotion,
    }),
    [
      theme,
      reducedMotion,
      osPrefersReducedMotion,
      effectiveOverride,
      setUserReducedMotionOverride,
      toggleReducedMotion,
    ],
  )

  const mergedStyle = React.useMemo<React.CSSProperties>(
    () => ({
      ...assistantThemeToCssVars(theme),
      ...style,
    }),
    [theme, style],
  )

  return (
    <AssistantThemeContext.Provider value={contextValue}>
      <div
        data-testid={testId}
        data-assistant-theme={theme.id}
        data-assistant-host={hostId ?? theme.id}
        data-color-scheme={theme.colorScheme}
        data-reduced-motion={reducedMotion ? "true" : "false"}
        data-os-reduced-motion={osPrefersReducedMotion ? "true" : "false"}
        className={className}
        style={mergedStyle}
      >
        <style>{BASE_ANIMATION_STYLE_CSS}</style>
        {children}
      </div>
    </AssistantThemeContext.Provider>
  )
}
