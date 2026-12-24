import * as React from "react"
import {
  Building2Icon,
  CheckCircle2Icon,
  CircleAlertIcon,
  GlobeIcon,
  ImageIcon,
  RotateCcwIcon,
  SaveIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  DEFAULT_STUDIO_BRANDING,
  fetchStudioBranding,
  saveStudioBranding,
  useStudioBranding,
} from "@/lib/studio-branding-store"
import type { StudioConnectionConfig } from "@/lib/studio-types"
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
} from "./SettingsLayoutPrimitives"

function svgToBase64DataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg)
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`
}

const PRESET_HOSPITAL_LOGOS: ReadonlyArray<{
  readonly id: string
  readonly label: string
  readonly dataUrl: string
}> = [
  {
    id: "medical-cross-teal",
    label: "青翠医疗十字",
    dataUrl: svgToBase64DataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0d9488"/><path d="M26 14h12v12h12v12H38v12H26V38H14V26h12z" fill="#ffffff"/></svg>',
    ),
  },
  {
    id: "hospital-shield-blue",
    label: "院区蓝盾影像",
    dataUrl: svgToBase64DataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1d4ed8"/><path d="M32 10l18 7v14c0 12.2-7.7 21.8-18 25-10.3-3.2-18-12.8-18-25V17l18-7z" fill="#ffffff" fill-opacity="0.18"/><path d="M28 20h8v8h8v8h-8v8h-8v-8h-8v-8h8z" fill="#ffffff"/></svg>',
    ),
  },
  {
    id: "radiology-rings-clay",
    label: "暖陶三维影像",
    dataUrl: svgToBase64DataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#c25e3e"/><circle cx="32" cy="32" r="18" fill="none" stroke="#ffffff" stroke-width="4.5"/><circle cx="32" cy="32" r="8" fill="#ffffff"/></svg>',
    ),
  },
]

async function readLogoFileToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("请选择 PNG、JPG、WebP 或 SVG 格式的图片文件。")
  }
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error("读取图片文件失败"))
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result)
      else reject(new Error("无法解析图片内容"))
    }
    reader.readAsDataURL(file)
  })

  // SVG: return safe base64 directly
  if (file.type === "image/svg+xml" || rawUrl.startsWith("data:image/svg+xml")) {
    if (rawUrl.length > 420_000) {
      throw new Error("SVG 文件过大，请压缩至 300 KB 以内。")
    }
    return rawUrl
  }

  // Raster images: resize cleanly onto a crisp 256x256 transparent PNG canvas
  if (typeof Image === "undefined" || typeof document === "undefined") {
    return rawUrl
  }
  return new Promise<string>((resolve) => {
    const img = new Image()
    img.onerror = () => resolve(rawUrl)
    img.onload = () => {
      const maxDim = 256
      const scale = Math.min(1, maxDim / Math.max(1, img.width, img.height))
      const w = Math.max(1, Math.round(img.width * scale))
      const h = Math.max(1, Math.round(img.height * scale))
      try {
        const canvas = document.createElement("canvas")
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext("2d")
        if (!ctx) {
          resolve(rawUrl)
          return
        }
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(img, 0, 0, w, h)
        resolve(canvas.toDataURL("image/png"))
      } catch {
        resolve(rawUrl)
      }
    }
    img.src = rawUrl
  })
}

export interface BrandingSettingsSectionProps {
  readonly connection: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly flashingAnchor?: string | null
}

export function BrandingSettingsSection({
  connection,
  fetchImpl,
  flashingAnchor,
}: BrandingSettingsSectionProps) {
  const branding = useStudioBranding()
  const [productName, setProductName] = React.useState(branding.productName)
  const [subtitle, setSubtitle] = React.useState(branding.subtitle)
  const [logoDataUrl, setLogoDataUrl] = React.useState(branding.logoDataUrl)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [savedNotice, setSavedNotice] = React.useState<string | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)

  React.useEffect(() => {
    void fetchStudioBranding(connection, fetchImpl)
      .then((fresh) => {
        setProductName(fresh.productName)
        setSubtitle(fresh.subtitle)
        setLogoDataUrl(fresh.logoDataUrl)
      })
      .catch(() => {
        // Keep current cached values
      })
  }, [connection, fetchImpl])

  const previewName = productName.trim() || DEFAULT_STUDIO_BRANDING.productName
  const previewSubtitle = subtitle.trim()
  const previewTabTitle = previewSubtitle
    ? `${previewName} · ${previewSubtitle}`
    : `${previewName} · 研究工作台`

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    setError(null)
    setSavedNotice(null)
    try {
      const dataUrl = await readLogoFileToDataUrl(file)
      setLogoDataUrl(dataUrl)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    setSavedNotice(null)
    try {
      const updated = await saveStudioBranding(
        connection,
        {
          productName: productName.trim() || DEFAULT_STUDIO_BRANDING.productName,
          subtitle: subtitle.trim(),
          logoDataUrl,
        },
        fetchImpl,
      )
      setProductName(updated.productName)
      setSubtitle(updated.subtitle)
      setLogoDataUrl(updated.logoDataUrl)
      setSavedNotice("医院品牌、产品名称与 Logo 已保存到服务端，打开 Web 界面立即生效。")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    setSaving(true)
    setError(null)
    setSavedNotice(null)
    try {
      const updated = await saveStudioBranding(
        connection,
        {
          productName: DEFAULT_STUDIO_BRANDING.productName,
          subtitle: "",
          logoDataUrl: "",
        },
        fetchImpl,
      )
      setProductName(updated.productName)
      setSubtitle(updated.subtitle)
      setLogoDataUrl(updated.logoDataUrl)
      setSavedNotice("已恢复默认产品名称与 Logo。")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-7" data-testid="settings-branding-panel">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight">
              医院品牌与 Logo 定制
            </h1>
            <SettingsScopeBadge scope="workspace" />
          </div>
          <p className="text-xs text-muted-foreground">
            为不同医院或科室定制产品名称、机构副标题与专属 Logo；配置持久化在服务端，所有浏览器打开 Web 端均实时显示。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-agent-confirm="确认恢复默认医院品牌名称与图标"
            data-testid="settings-branding-reset-btn"
            disabled={saving}
            onClick={() => void handleReset()}
          >
            <RotateCcwIcon className="size-3.5" />
            恢复默认
          </Button>
          <Button
            type="button"
            size="sm"
            data-agent-confirm="确认保存医院品牌配置并应用到 Web 界面"
            data-testid="settings-branding-save-btn"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <SaveIcon className="size-3.5" />
            {saving ? "保存中…" : "保存并应用到 Web"}
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <CircleAlertIcon className="size-4" />
          <AlertTitle>保存品牌配置失败</AlertTitle>
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      ) : null}

      {savedNotice ? (
        <Alert data-testid="settings-branding-saved-alert">
          <CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />
          <AlertDescription className="text-xs">{savedNotice}</AlertDescription>
        </Alert>
      ) : null}

      {/* Live Preview */}
      <SettingsSection
        title={<h2 className="text-sm font-semibold">实时效果预览</h2>}
        description="保存后将同步更新左侧导航栏 Logo/标题、浏览器标签页标题与图标（Favicon），以及 AI 助手的产品身份。"
      >
        <div
          className={`grid grid-cols-1 gap-3 sm:grid-cols-2 ${
            flashingAnchor === "hospital-branding" ? "rounded-xl bg-selected-clay/50 p-1" : ""
          }`}
          data-settings-anchor="hospital-branding"
        >
          {/* Sidebar Header Preview */}
          <div className="rounded-xl border border-border bg-sidebar p-3.5">
            <div className="mb-2 text-[10.5px] font-medium text-muted-foreground">
              左侧导航栏展示效果
            </div>
            <div className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-background/80 px-3 py-2">
              {logoDataUrl ? (
                <img
                  src={logoDataUrl}
                  alt={previewName}
                  className="size-7 shrink-0 rounded-lg object-contain"
                />
              ) : (
                <span className="studio-logo-mark shrink-0" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              )}
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-foreground">
                  {previewName}
                </div>
                {previewSubtitle ? (
                  <div className="truncate text-[10.5px] text-muted-foreground">
                    {previewSubtitle}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {/* Browser Tab Preview */}
          <div className="rounded-xl border border-border bg-muted/35 p-3.5">
            <div className="mb-2 text-[10.5px] font-medium text-muted-foreground">
              浏览器标签页（Title &amp; Favicon）
            </div>
            <div className="inline-flex max-w-full items-center gap-2 rounded-t-lg border border-border bg-background px-3 py-1.5 text-xs shadow-2xs">
              {logoDataUrl ? (
                <img
                  src={logoDataUrl}
                  alt=""
                  className="size-4 shrink-0 rounded-xs object-contain"
                />
              ) : (
                <GlobeIcon className="size-3.5 shrink-0 text-warm-clay" />
              )}
              <span className="truncate font-medium text-foreground">
                {previewTabTitle}
              </span>
            </div>
          </div>
        </div>
      </SettingsSection>

      {/* Product Name & Hospital Subtitle */}
      <SettingsSection title={<h2 className="text-sm font-semibold">名称与机构标识</h2>}>
        <SettingsCard>
          <SettingsRow
            label={
              <span className="inline-flex items-center gap-1.5">
                <Building2Icon className="size-3.5 text-warm-clay" />
                <span>产品名称</span>
              </span>
            }
            description="显示在侧栏顶部、浏览器标签页与 AI 助手身份中（最多 60 字符）。"
          >
            <Input
              value={productName}
              data-testid="settings-branding-product-name"
              maxLength={60}
              placeholder="例如：协和肝胆智能影像中心"
              onChange={(e) => {
                setProductName(e.target.value)
                setSavedNotice(null)
              }}
              className="h-8 w-64 text-xs"
            />
          </SettingsRow>
          <SettingsRow
            label="医院 / 科室副标题（可选）"
            description="显示在产品名称下方及标签页后缀，用于区分不同院区或专科。"
          >
            <Input
              value={subtitle}
              data-testid="settings-branding-subtitle"
              maxLength={80}
              placeholder="例如：北京协和医院 · 影像科"
              onChange={(e) => {
                setSubtitle(e.target.value)
                setSavedNotice(null)
              }}
              className="h-8 w-64 text-xs"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {/* Logo Upload & Presets */}
      <SettingsSection
        title={<h2 className="text-sm font-semibold">机构 Logo 图片</h2>}
        description="支持上传医院院徽 PNG / JPG / WebP / SVG（自动缩放至 256px 清晰尺寸，安全保存于服务端），或一键选用内置医疗图标。"
      >
        <SettingsCard>
          <div className="space-y-3.5 px-4 py-3.5">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/40">
                {logoDataUrl ? (
                  <img
                    src={logoDataUrl}
                    alt="Logo 预览"
                    data-testid="settings-branding-logo-preview"
                    className="size-12 object-contain"
                  />
                ) : (
                  <span className="studio-logo-mark scale-125" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/svg+xml"
                  data-testid="settings-branding-logo-file"
                  className="hidden"
                  onChange={(e) => void handleFileChange(e)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <UploadIcon className="size-3.5" />
                  上传医院 Logo
                </Button>
                {logoDataUrl ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setLogoDataUrl("")
                      setSavedNotice(null)
                    }}
                  >
                    <Trash2Icon className="size-3.5" />
                    恢复默认图标
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <ImageIcon className="size-3" />
                <span>或快速选用内置医疗图标预设：</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {PRESET_HOSPITAL_LOGOS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`settings-branding-preset-${preset.id}`}
                    onClick={() => {
                      setLogoDataUrl(preset.dataUrl)
                      setSavedNotice(null)
                    }}
                    className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                      logoDataUrl === preset.dataUrl
                        ? "border-brand-clay bg-selected-clay/60 font-medium text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                    }`}
                  >
                    <img
                      src={preset.dataUrl}
                      alt={preset.label}
                      className="size-5 rounded-sm object-contain"
                    />
                    <span>{preset.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>
    </div>
  )
}
