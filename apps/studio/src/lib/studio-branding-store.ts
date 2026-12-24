import * as React from "react"
import type { StudioConnectionConfig } from "@/lib/studio-types"

const BRANDING_STORAGE_KEY = "ms-studio-branding:v1"
const BRANDING_CHANGE_EVENT = "ms-studio:branding-change"
const DEFAULT_FAVICON_HREF =
  "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='3' fill='%23d97757'/></svg>"

export interface StudioBrandingState {
  readonly productName: string
  readonly subtitle: string
  readonly logoDataUrl: string
  readonly updatedAt: string | null
}

export const DEFAULT_STUDIO_BRANDING: StudioBrandingState = {
  productName: "Medical Spatial",
  subtitle: "",
  logoDataUrl: "",
  updatedAt: null,
}

function sanitizeBranding(raw: unknown): StudioBrandingState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_STUDIO_BRANDING
  }
  const rec = raw as Record<string, unknown>
  const productName =
    typeof rec.productName === "string" && rec.productName.trim()
      ? rec.productName.trim().slice(0, 60)
      : DEFAULT_STUDIO_BRANDING.productName
  const subtitle =
    typeof rec.subtitle === "string" ? rec.subtitle.trim().slice(0, 80) : ""
  const logoDataUrl =
    typeof rec.logoDataUrl === "string" &&
    /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,/i.test(
      rec.logoDataUrl.trim(),
    )
      ? rec.logoDataUrl.trim()
      : ""
  const updatedAt =
    typeof rec.updatedAt === "string" ? rec.updatedAt : null
  return { productName, subtitle, logoDataUrl, updatedAt }
}

let cachedRaw: string | null | undefined
let cachedBranding: StudioBrandingState = DEFAULT_STUDIO_BRANDING

export function applyBrandingToDocument(branding: StudioBrandingState): void {
  if (typeof document === "undefined") return
  document.title = branding.subtitle
    ? `${branding.productName} · ${branding.subtitle}`
    : `${branding.productName} · 研究工作台`

  let iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!iconLink) {
    iconLink = document.createElement("link")
    iconLink.rel = "icon"
    document.head.appendChild(iconLink)
  }
  iconLink.href = branding.logoDataUrl || DEFAULT_FAVICON_HREF
}

export function readStudioBranding(): StudioBrandingState {
  if (typeof window === "undefined") return DEFAULT_STUDIO_BRANDING
  try {
    const raw = window.localStorage.getItem(BRANDING_STORAGE_KEY)
    if (raw === cachedRaw && raw !== null) return cachedBranding
    if (raw === null) {
      cachedRaw = null
      cachedBranding = DEFAULT_STUDIO_BRANDING
      return cachedBranding
    }
    const parsed = sanitizeBranding(JSON.parse(raw))
    cachedRaw = raw
    cachedBranding = parsed
    return parsed
  } catch {
    return DEFAULT_STUDIO_BRANDING
  }
}

export function setLocalStudioBranding(
  next: StudioBrandingState,
): StudioBrandingState {
  const sanitized = sanitizeBranding(next)
  cachedBranding = sanitized
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(sanitized)
      window.localStorage.setItem(BRANDING_STORAGE_KEY, serialized)
      cachedRaw = serialized
      window.dispatchEvent(new CustomEvent(BRANDING_CHANGE_EVENT))
    } catch {
      // Ignore quota errors
    }
  }
  applyBrandingToDocument(sanitized)
  return sanitized
}

function buildAuthHeaders(
  connection: StudioConnectionConfig,
  json = false,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" }
  if (json) headers["Content-Type"] = "application/json"
  if (connection.sessionToken) {
    headers["X-MS-Session"] = connection.sessionToken
  } else if (connection.token) {
    headers["Authorization"] = `Bearer ${connection.token}`
  }
  return headers
}

export async function fetchStudioBranding(
  connection: StudioConnectionConfig,
  fetchImpl?: typeof globalThis.fetch,
): Promise<StudioBrandingState> {
  const fetchFn: typeof globalThis.fetch =
    fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")
  const res = await fetchFn(`${baseUrl}/v1/branding`, {
    headers: buildAuthHeaders(connection),
  })
  if (!res.ok) {
    return readStudioBranding()
  }
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean
    data?: unknown
  }
  if (body.ok && body.data) {
    return setLocalStudioBranding(sanitizeBranding(body.data))
  }
  return readStudioBranding()
}

export async function saveStudioBranding(
  connection: StudioConnectionConfig,
  patch: {
    readonly productName?: string
    readonly subtitle?: string
    readonly logoDataUrl?: string
  },
  fetchImpl?: typeof globalThis.fetch,
): Promise<StudioBrandingState> {
  const fetchFn: typeof globalThis.fetch =
    fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")
  const res = await fetchFn(`${baseUrl}/v1/branding`, {
    method: "PUT",
    headers: buildAuthHeaders(connection, true),
    body: JSON.stringify(patch),
  })
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean
    data?: unknown
    error?: { message?: string }
  }
  if (!res.ok || !body.ok || !body.data) {
    throw new Error(body.error?.message || `保存品牌配置失败 (HTTP ${res.status})`)
  }
  return setLocalStudioBranding(sanitizeBranding(body.data))
}

function subscribeStudioBranding(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onCustom = () => listener()
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === BRANDING_STORAGE_KEY) {
      cachedRaw = undefined
      listener()
    }
  }
  window.addEventListener(BRANDING_CHANGE_EVENT, onCustom)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(BRANDING_CHANGE_EVENT, onCustom)
    window.removeEventListener("storage", onStorage)
  }
}

export function useStudioBranding(): StudioBrandingState {
  return React.useSyncExternalStore(
    subscribeStudioBranding,
    readStudioBranding,
    () => DEFAULT_STUDIO_BRANDING,
  )
}
