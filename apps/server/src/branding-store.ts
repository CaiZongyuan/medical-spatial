import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CoreStoreError } from "@medical-spatial/core"

export interface StudioBrandingConfig {
  readonly productName: string
  readonly subtitle: string
  readonly logoDataUrl: string
  readonly updatedAt: string | null
}

export const DEFAULT_STUDIO_BRANDING: StudioBrandingConfig = {
  productName: "Medical Spatial",
  subtitle: "",
  logoDataUrl: "",
  updatedAt: null,
}

const MAX_LOGO_DATA_URL_LENGTH = 450_000
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i
const UNSAFE_SVG_RE = /<script\b|javascript:|<foreignobject\b|\bon[a-z]+\s*=/i

export function validateBrandingLogoDataUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (trimmed.length > MAX_LOGO_DATA_URL_LENGTH) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Logo 图片体积过大，请上传小于 300 KB 的 PNG / JPG / WebP / SVG 图片。",
    )
  }
  if (!SAFE_DATA_IMAGE_RE.test(trimmed)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Logo 仅支持安全的 PNG / JPG / WebP / GIF / SVG Base64 图片格式。",
    )
  }
  const normalized = trimmed.replace(/\s+/g, "")
  if (/^data:image\/svg\+xml;base64,/i.test(normalized)) {
    const b64 = normalized.slice(normalized.indexOf(",") + 1)
    const decoded = Buffer.from(b64, "base64").toString("utf8")
    if (UNSAFE_SVG_RE.test(decoded)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "SVG Logo 包含不安全的脚本或事件属性，已被拒绝。",
      )
    }
  }
  return normalized
}

export class StudioBrandingStore {
  readonly #filePath: string
  #cached: StudioBrandingConfig | null = null

  constructor(stateDir: string) {
    this.#filePath = join(stateDir, "branding.json")
  }

  get(): StudioBrandingConfig {
    if (this.#cached) return this.#cached
    if (existsSync(this.#filePath)) {
      try {
        const parsed = JSON.parse(
          readFileSync(this.#filePath, "utf8"),
        ) as Record<string, unknown>
        const productName =
          typeof parsed.productName === "string" && parsed.productName.trim()
            ? parsed.productName.trim().slice(0, 60)
            : DEFAULT_STUDIO_BRANDING.productName
        const subtitle =
          typeof parsed.subtitle === "string"
            ? parsed.subtitle.trim().slice(0, 80)
            : ""
        let logoDataUrl = ""
        if (typeof parsed.logoDataUrl === "string" && parsed.logoDataUrl.trim()) {
          try {
            logoDataUrl = validateBrandingLogoDataUrl(parsed.logoDataUrl)
          } catch {
            logoDataUrl = ""
          }
        }
        const updatedAt =
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
        this.#cached = { productName, subtitle, logoDataUrl, updatedAt }
        return this.#cached
      } catch {
        // Fallback to defaults on unreadable file
      }
    }
    this.#cached = { ...DEFAULT_STUDIO_BRANDING }
    return this.#cached
  }

  save(patch: {
    readonly productName?: unknown
    readonly subtitle?: unknown
    readonly logoDataUrl?: unknown
  }): StudioBrandingConfig {
    const cur = this.get()
    let productName = cur.productName
    if (patch.productName !== undefined) {
      if (typeof patch.productName !== "string") {
        throw new CoreStoreError("INVALID_ARGUMENT", "productName must be a string.")
      }
      const trimmed = patch.productName.trim().slice(0, 60)
      productName = trimmed || DEFAULT_STUDIO_BRANDING.productName
    }

    let subtitle = cur.subtitle
    if (patch.subtitle !== undefined) {
      if (typeof patch.subtitle !== "string") {
        throw new CoreStoreError("INVALID_ARGUMENT", "subtitle must be a string.")
      }
      subtitle = patch.subtitle.trim().slice(0, 80)
    }

    let logoDataUrl = cur.logoDataUrl
    if (patch.logoDataUrl !== undefined) {
      if (typeof patch.logoDataUrl !== "string") {
        throw new CoreStoreError("INVALID_ARGUMENT", "logoDataUrl must be a string.")
      }
      logoDataUrl = validateBrandingLogoDataUrl(patch.logoDataUrl)
    }

    const next: StudioBrandingConfig = {
      productName,
      subtitle,
      logoDataUrl,
      updatedAt: new Date().toISOString(),
    }
    mkdirSync(dirname(this.#filePath), { recursive: true })
    writeFileSync(this.#filePath, JSON.stringify(next, null, 2), "utf8")
    this.#cached = next
    return next
  }
}
