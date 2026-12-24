import {
  type ArtifactRef,
  containsLocalFilesystemPath,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type StudioEmbedBootConfig,
  parseEmbedArtifactRef,
  parseStrictEmbedOrigin,
} from "./studio-embed-bridge"
import type {
  StudioConnectionConfig,
  StudioPersistedWorkspaceState,
  StudioRecentPosition,
  StudioStudyItem,
  StudioView,
} from "./studio-types"

const SESSION_CONNECTION_KEY = "medical-spatial:studio:connection:v1"
const WORKSPACE_STATE_PREFIX = "medical-spatial:studio:workspace:v1:"
const MAX_RECENT_STUDIES = 8

const VALID_VIEWS = new Set<StudioView>([
  "cases",
  "workbench",
  "projects",
  "library",
  "reviews",
  "history",
  "settings",
  "project",
  "study",
])

export interface BootstrapResolution {
  readonly connection: StudioConnectionConfig
  readonly scrubbedUrlToken: boolean
  readonly explicitUrlAuthProvided: boolean
  readonly embed: StudioEmbedBootConfig
  readonly initialRouteHint: {
    readonly view?: StudioView
    readonly directoryFilter?: "all" | "projects" | "cases" | "scripts"
    readonly projectId?: string
    readonly volumeId?: string
    readonly volumeRef?: ArtifactRef
    readonly segmentationRef?: ArtifactRef
    readonly commentId?: string
    readonly sliceIndex?: number
  } | null
}

function safeStorageGet(storage: Storage | undefined, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null
  } catch {
    return null
  }
}

function safeStorageSet(
  storage: Storage | undefined,
  key: string,
  value: string,
): void {
  try {
    storage?.setItem(key, value)
  } catch {
    // Ignore storage quota or restricted context errors cleanly.
  }
}

function safeStorageRemove(storage: Storage | undefined, key: string): void {
  try {
    storage?.removeItem(key)
  } catch {
    // Ignore storage access errors cleanly.
  }
}

export function syncUrlRouteHint(next: {
  readonly view: StudioView
  readonly filter?: "all" | "projects" | "cases" | "scripts" | null
  readonly projectId?: string | null
  readonly volumeId?: string | null
  readonly sliceIndex?: number | null
}): void {
  if (typeof window === "undefined") return
  try {
    const url = new URL(window.location.href)
    const params = url.searchParams
    params.set("view", next.view)
    if (next.filter && next.filter !== "all") {
      params.set("filter", next.filter)
    } else {
      params.delete("filter")
    }
    if (next.projectId) {
      params.set("projectId", next.projectId)
    } else {
      params.delete("projectId")
    }
    if (next.volumeId) {
      params.set("volumeId", next.volumeId)
    } else {
      params.delete("volumeId")
    }
    if (typeof next.sliceIndex === "number" && Number.isFinite(next.sliceIndex)) {
      params.set("slice", String(Math.max(0, Math.trunc(next.sliceIndex))))
    } else {
      params.delete("slice")
    }
    const nextSearch = params.toString()
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`
    window.history.replaceState(window.history.state, "", nextUrl)
  } catch {
    // Ignore in restricted history contexts.
  }
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "")
}

export function saveSessionConnection(config: StudioConnectionConfig): void {
  if (typeof window === "undefined") return
  safeStorageSet(
    window.sessionStorage,
    SESSION_CONNECTION_KEY,
    JSON.stringify({
      baseUrl: normalizeBaseUrl(config.baseUrl),
      workspaceId: config.workspaceId.trim(),
      ...(config.token ? { token: config.token } : {}),
      ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
    }),
  )
}

export function loadSessionConnection(): Partial<StudioConnectionConfig> | null {
  if (typeof window === "undefined") return null
  const raw = safeStorageGet(window.sessionStorage, SESSION_CONNECTION_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : undefined,
      workspaceId:
        typeof parsed.workspaceId === "string" ? parsed.workspaceId : undefined,
      token: typeof parsed.token === "string" ? parsed.token : undefined,
      sessionToken:
        typeof parsed.sessionToken === "string" ? parsed.sessionToken : undefined,
    }
  } catch {
    return null
  }
}

/**
 * Resolves initial connection config from URL query parameters, props, and sessionStorage.
 * Immediately scrubs `token` and `sessionToken` from the browser URL via `history.replaceState`
 * so bearer credentials never remain visible in location.href or browser history.
 */
export function resolveAndScrubBootstrap(props: {
  apiBaseUrl?: string
  initialWorkspaceId?: string
  initialToken?: string
  initialSessionToken?: string
  embedMode?: boolean
  allowedParentOrigin?: string
  readOnly?: boolean
}): BootstrapResolution {
  const stored = loadSessionConnection()
  let urlBaseUrl: string | undefined
  let urlWorkspaceId: string | undefined
  let urlToken: string | undefined
  let urlSessionToken: string | undefined
  let scrubbedUrlToken = false
  let initialRouteHint: BootstrapResolution["initialRouteHint"] = null
  let urlEmbedEnabled = false
  let rawUrlParentOrigin: string | undefined
  let urlReadOnly = false
  let urlProjectId: string | undefined
  let urlVolumeRef: ArtifactRef | undefined
  let urlSegmentationRef: ArtifactRef | undefined
  let urlCommentId: string | undefined

  if (typeof window !== "undefined") {
    const url = new URL(window.location.href)
    const params = url.searchParams

    const launchSession = /^#sessionToken=(ms_browser_[A-Za-z0-9_-]+)$/.exec(url.hash)?.[1]
    urlBaseUrl =
      params.get("apiBaseUrl")?.trim() ||
      params.get("baseUrl")?.trim() ||
      undefined
    urlWorkspaceId = params.get("workspaceId")?.trim() || undefined
    urlToken = params.get("token")?.trim() || undefined
    urlSessionToken = params.get("sessionToken")?.trim() || undefined

    const rawEmbed = params.get("embed")?.trim().toLowerCase()
    const rawEmbedMode = params.get("embedMode")?.trim().toLowerCase()
    urlEmbedEnabled =
      rawEmbed === "1" ||
      rawEmbed === "true" ||
      rawEmbedMode === "iframe"
    rawUrlParentOrigin =
      params.get("parentOrigin")?.trim() ||
      params.get("allowedParentOrigin")?.trim() ||
      undefined
    const rawReadOnly = params.get("readOnly")?.trim().toLowerCase()
    urlReadOnly = rawReadOnly === "1" || rawReadOnly === "true"

    const rawView = params.get("view")?.trim() as StudioView | undefined
    const rawFilter = params.get("filter")?.trim()
    const directoryFilter =
      rawFilter === "all" ||
      rawFilter === "projects" ||
      rawFilter === "cases" ||
      rawFilter === "scripts"
        ? rawFilter
        : rawView === "cases"
          ? "cases"
          : undefined
    const rawProjectId = params.get("projectId")?.trim() || undefined
    urlProjectId = rawProjectId
    const parsedVolumeRef = parseEmbedArtifactRef(params.get("volumeRef"))
    const parsedSegRef = parseEmbedArtifactRef(params.get("segmentationRef"))
    urlVolumeRef = parsedVolumeRef ?? undefined
    urlSegmentationRef = parsedSegRef ?? undefined
    urlCommentId = params.get("commentId")?.trim() || undefined

    const rawVolumeId =
      params.get("volumeId")?.trim() || parsedVolumeRef?.id || undefined
    const rawSlice = params.get("slice")?.trim()
    const parsedSlice =
      rawSlice !== undefined && /^\d+$/.test(rawSlice)
        ? Number(rawSlice)
        : undefined

    if (
      (rawView && VALID_VIEWS.has(rawView)) ||
      Boolean(directoryFilter) ||
      rawProjectId ||
      rawVolumeId ||
      urlVolumeRef ||
      urlSegmentationRef ||
      urlCommentId ||
      parsedSlice !== undefined
    ) {
      initialRouteHint = {
        ...(rawView && VALID_VIEWS.has(rawView) ? { view: rawView } : {}),
        ...(directoryFilter ? { directoryFilter } : {}),
        ...(rawProjectId ? { projectId: rawProjectId } : {}),
        ...(rawVolumeId ? { volumeId: rawVolumeId } : {}),
        ...(urlVolumeRef ? { volumeRef: urlVolumeRef } : {}),
        ...(urlSegmentationRef ? { segmentationRef: urlSegmentationRef } : {}),
        ...(urlCommentId ? { commentId: urlCommentId } : {}),
        ...(parsedSlice !== undefined ? { sliceIndex: parsedSlice } : {}),
      }
    }

    if (launchSession) {
      // Local launches always use the serving origin, even after a previous remote connection.
      urlBaseUrl = ""
      urlWorkspaceId = ""
      urlSessionToken = launchSession
      url.hash = ""
    }
    if (launchSession || params.has("token") || params.has("sessionToken")) {
      params.delete("token")
      params.delete("sessionToken")
      scrubbedUrlToken = true
      const nextSearch = params.toString()
      const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`
      try {
        window.history.replaceState(window.history.state, "", nextUrl)
      } catch {
        // Ignore in restricted history contexts.
      }
    }
  }

  const embedEnabled = Boolean(props.embedMode || urlEmbedEnabled)
  const rawParentOrigin = props.allowedParentOrigin ?? rawUrlParentOrigin
  const parsedParentOrigin = parseStrictEmbedOrigin(rawParentOrigin)
  const embed: StudioEmbedBootConfig = {
    enabled: embedEnabled,
    allowedParentOrigin: parsedParentOrigin,
    invalidParentOriginProvided: Boolean(
      embedEnabled && rawParentOrigin && !parsedParentOrigin,
    ),
    readOnly: Boolean(props.readOnly || urlReadOnly),
    ...(urlProjectId ? { initialProjectId: urlProjectId } : {}),
    ...(urlVolumeRef ? { initialVolumeRef: urlVolumeRef } : {}),
    ...(urlSegmentationRef ? { initialSegmentationRef: urlSegmentationRef } : {}),
    ...(urlCommentId ? { initialCommentId: urlCommentId } : {}),
  }

  const explicitUrlAuthProvided = Boolean(urlToken || urlSessionToken)

  const baseUrl = normalizeBaseUrl(
    urlBaseUrl ?? props.apiBaseUrl ?? stored?.baseUrl ?? "",
  )
  const workspaceId = (
    urlWorkspaceId ??
    props.initialWorkspaceId ??
    stored?.workspaceId ??
    ""
  ).trim()

  // Browser-origin Core credentials (`ms_browser_*` or explicit `sessionToken`) use X-MS-Session.
  const rawToken = explicitUrlAuthProvided
    ? urlToken
    : (props.initialToken ?? stored?.token)
  const rawSessionToken = explicitUrlAuthProvided
    ? urlSessionToken
    : (props.initialSessionToken ?? stored?.sessionToken)

  const isBrowserSessionToken = (value?: string) =>
    Boolean(value && value.startsWith("ms_browser_"))

  let token: string | undefined
  let sessionToken: string | undefined
  if (rawSessionToken) {
    sessionToken = rawSessionToken
  } else if (isBrowserSessionToken(rawToken)) {
    sessionToken = rawToken
  } else if (rawToken) {
    token = rawToken
  }

  const connection: StudioConnectionConfig = {
    baseUrl,
    workspaceId,
    ...(token ? { token } : {}),
    ...(sessionToken ? { sessionToken } : {}),
  }

  if (baseUrl || workspaceId || token || sessionToken) {
    saveSessionConnection(connection)
  }

  return {
    connection,
    scrubbedUrlToken,
    explicitUrlAuthProvided,
    embed,
    initialRouteHint,
  }
}

function workspaceStorageKey(workspaceId: string): string {
  return `${WORKSPACE_STATE_PREFIX}${workspaceId.trim() || "default"}`
}

export function createEmptyWorkspaceState(): StudioPersistedWorkspaceState {
  return {
    schemaVersion: 1,
    activeView: "workbench",
    activeProjectId: null,
    activeStudy: null,
    recentStudies: [],
    sidebarCollapsed: false,
  }
}

export function loadPersistedWorkspaceState(
  workspaceId: string,
): StudioPersistedWorkspaceState {
  if (typeof window === "undefined" || !workspaceId.trim()) {
    return createEmptyWorkspaceState()
  }
  const raw = safeStorageGet(
    window.localStorage,
    workspaceStorageKey(workspaceId),
  )
  if (!raw) return createEmptyWorkspaceState()
  try {
    const parsed = JSON.parse(raw) as Partial<StudioPersistedWorkspaceState>
    if (parsed.schemaVersion !== 1) return createEmptyWorkspaceState()
    const activeView: StudioView =
      parsed.activeView && VALID_VIEWS.has(parsed.activeView)
        ? parsed.activeView
        : "workbench"
    const recentStudies = Array.isArray(parsed.recentStudies)
      ? parsed.recentStudies
          .filter(
            (item): item is StudioRecentPosition =>
              Boolean(item) &&
              typeof item.projectId === "string" &&
              typeof item.volumeId === "string" &&
              typeof item.volumeRevision === "number" &&
              typeof item.sliceIndex === "number" &&
              !containsLocalFilesystemPath(item.projectName ?? "") &&
              !containsLocalFilesystemPath(item.volumeName ?? ""),
          )
          .slice(0, MAX_RECENT_STUDIES)
      : []

    const activeStudy =
      parsed.activeStudy &&
      typeof parsed.activeStudy.projectId === "string" &&
      typeof parsed.activeStudy.volumeId === "string" &&
      typeof parsed.activeStudy.volumeRevision === "number"
        ? {
            projectId: parsed.activeStudy.projectId,
            volumeId: parsed.activeStudy.volumeId,
            volumeRevision: parsed.activeStudy.volumeRevision,
            segmentationId:
              typeof parsed.activeStudy.segmentationId === "string"
                ? parsed.activeStudy.segmentationId
                : null,
            segmentationRevision:
              typeof parsed.activeStudy.segmentationRevision === "number"
                ? parsed.activeStudy.segmentationRevision
                : null,
            draftId:
              typeof parsed.activeStudy.draftId === "string"
                ? parsed.activeStudy.draftId
                : null,
            sliceIndex: Math.max(
              0,
              Math.trunc(parsed.activeStudy.sliceIndex ?? 0),
            ),
          }
        : null

    return {
      schemaVersion: 1,
      activeView,
      activeProjectId:
        typeof parsed.activeProjectId === "string"
          ? parsed.activeProjectId
          : null,
      activeStudy,
      recentStudies,
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
    }
  } catch {
    return createEmptyWorkspaceState()
  }
}

export function savePersistedWorkspaceState(
  workspaceId: string,
  state: StudioPersistedWorkspaceState,
): void {
  if (typeof window === "undefined" || !workspaceId.trim()) return
  safeStorageSet(
    window.localStorage,
    workspaceStorageKey(workspaceId),
    JSON.stringify({
      ...state,
      recentStudies: state.recentStudies.slice(0, MAX_RECENT_STUDIES),
    }),
  )
}

export function clearPersistedWorkspaceState(workspaceId: string): void {
  if (typeof window === "undefined" || !workspaceId.trim()) return
  safeStorageRemove(window.localStorage, workspaceStorageKey(workspaceId))
}

/**
 * Strictly prunes persisted recent positions and active scope against live authorized
 * Core projects and studies so unauthorized or stale projects/studies NEVER leak.
 */
export function pruneRecentPositionsByAuthorization(
  recents: readonly StudioRecentPosition[],
  authorizedProjectIds: ReadonlySet<string>,
  authorizedStudiesByKey?: ReadonlyMap<string, StudioStudyItem>,
): StudioRecentPosition[] {
  const result: StudioRecentPosition[] = []
  for (const item of recents) {
    if (!authorizedProjectIds.has(item.projectId)) continue
    const studyKey = `${item.projectId}:${item.volumeId}`
    const liveStudy = authorizedStudiesByKey?.get(studyKey)
    if (authorizedStudiesByKey && !liveStudy) continue
    const maxSlice = liveStudy
      ? Math.max(0, liveStudy.sliceCount - 1)
      : Math.max(0, item.sliceCount - 1)
    result.push({
      ...item,
      projectName: liveStudy?.projectName ?? item.projectName,
      volumeName: liveStudy?.name ?? item.volumeName,
      volumeRevision: liveStudy?.volumeRef.revision ?? item.volumeRevision,
      sliceCount: liveStudy?.sliceCount ?? item.sliceCount,
      spacingMm: liveStudy?.spacingMm ?? item.spacingMm,
      status: liveStudy?.status ?? item.status,
      sliceIndex: Math.min(Math.max(0, item.sliceIndex), maxSlice),
    })
  }
  return result.slice(0, MAX_RECENT_STUDIES)
}

export function upsertRecentPosition(
  recents: readonly StudioRecentPosition[],
  entry: StudioRecentPosition,
): StudioRecentPosition[] {
  const filtered = recents.filter(
    (item) =>
      !(item.projectId === entry.projectId && item.volumeId === entry.volumeId),
  )
  return [entry, ...filtered].slice(0, MAX_RECENT_STUDIES)
}

/**
 * Extracts a safe basename suitable for Core upload staging (no host path separators).
 */
export function sanitizeUploadFileName(rawName: string, fallbackIndex = 0): string {
  const stripped = rawName
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .pop()
  const withoutControlChars = Array.from(stripped ?? `file-${fallbackIndex}.dcm`)
    .map((ch) => {
      const code = ch.charCodeAt(0)
      return code < 32 || code === 127 ? "_" : ch
    })
    .join("")
  const cleaned = withoutControlChars
    .trim()
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+|\.+$/g, "")
  if (!cleaned || cleaned.includes("..") || containsLocalFilesystemPath(cleaned)) {
    return `upload-${fallbackIndex}.dcm`
  }
  return cleaned.slice(0, 240)
}

export function sanitizeDisplayText(raw: string, fallback: string): string {
  return sanitizePublicMessage(raw, fallback)
}
