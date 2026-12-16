export {
  AssistantApprovalCard,
  type AssistantApprovalCallback,
  type AssistantApprovalCardProps,
} from "./components/AssistantApprovalCard.js"

export {
  AssistantEventTimeline,
  DEFAULT_RECENT_GROUP_LIMIT,
  type AssistantEventTimelineProps,
} from "./components/AssistantEventTimeline.js"

export {
  AssistantModelPicker,
  type AssistantModelPickerProps,
} from "./components/AssistantModelPicker.js"

export {
  AssistantStatusBar,
  type AssistantStatusBarProps,
} from "./components/AssistantStatusBar.js"

export {
  AssistantThinkingPicker,
  type AssistantThinkingPickerProps,
} from "./components/AssistantThinkingPicker.js"

export {
  AssistantWaitingLine,
  WAITING_ELAPSED_THRESHOLD_MS,
  WAITING_SLOW_STEP_THRESHOLD_MS,
  type AssistantWaitingLineProps,
} from "./components/AssistantWaitingLine.js"

export {
  hasSensitiveLeak,
  sanitizeDiagnosticDetails,
  sanitizeDiagnosticText,
} from "./sanitize.js"

export {
  AssistantThemeProvider,
  CLINMESH_CLINICAL_THEME,
  STUDIO_WARM_ATELIER_DARK_THEME,
  STUDIO_WARM_ATELIER_THEME,
  assistantThemeToCssVars,
  useAssistantTheme,
  useOsPrefersReducedMotion,
  type AssistantThemeContextValue,
  type AssistantThemeProviderProps,
  type AssistantThemeTokens,
} from "./themes.js"

export {
  DESTINATION_CLASS_LABELS,
  MODEL_SOURCE_LABELS,
  THINKING_LEVEL_LABELS,
  WAITING_PHASE_LABELS,
  buildApprovalViewModelFromToolRecord,
  deriveWaitingPhaseFromSession,
  extractRecoveryStateFromSession,
  findSelectedCatalogModel,
  formatElapsedCompact,
  groupAssistantActivityItems,
  projectSessionEventsToActivityItems,
  type AssistantActivityCategory,
  type AssistantActivityGroup,
  type AssistantActivityItem,
  type AssistantApprovalDomainKind,
  type AssistantApprovalMetadataRow,
  type AssistantApprovalViewModel,
  type AssistantConnectionState,
  type AssistantRecoveryState,
  type AssistantWaitingPhase,
} from "./view-model.js"
