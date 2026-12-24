import * as React from "react"
import type { VerifiedOpenArtifactReceipt } from "@medical-spatial/contracts"
import {
  BarChart3Icon,
  ChevronRightIcon,
  ClapperboardIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GlobeIcon,
  LayersIcon,
  PaletteIcon,
  PenToolIcon,
  PresentationIcon,
  SparklesIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { formatOpenArtifactTypeLabel } from "@/lib/studio-open-artifact-api"

export function openArtifactTypeIcon(typeId: string) {
  switch (typeId) {
    case "slides":
      return PresentationIcon
    case "sheets":
      return FileSpreadsheetIcon
    case "docs":
      return FileTextIcon
    case "data":
      return BarChart3Icon
    case "whiteboard":
      return PenToolIcon
    case "design":
      return LayersIcon
    case "design-system":
      return PaletteIcon
    case "motion":
      return ClapperboardIcon
    case "page":
      return GlobeIcon
    default:
      return SparklesIcon
  }
}

export interface OpenArtifactCardTarget {
  readonly artifactId: string
  readonly url: string
  readonly viewUrl: string | null
  readonly title: string
  readonly artifactType: string
}

export interface OpenArtifactCardProps {
  readonly receipt: VerifiedOpenArtifactReceipt
  readonly active?: boolean
  readonly onOpen: (target: OpenArtifactCardTarget) => void
}

export function OpenArtifactCard({
  receipt,
  active = false,
  onOpen,
}: OpenArtifactCardProps): React.JSX.Element {
  const Icon = openArtifactTypeIcon(receipt.artifactType)
  const typeLabel = formatOpenArtifactTypeLabel(receipt.artifactType)
  const target: OpenArtifactCardTarget = {
    artifactId: receipt.artifactId,
    url: receipt.url,
    viewUrl: receipt.viewUrl ?? null,
    title: receipt.title,
    artifactType: receipt.artifactType,
  }

  return (
    <button
      type="button"
      data-testid={`open-artifact-card-${receipt.artifactId}`}
      onClick={() => onOpen(target)}
      className={`group mt-2 flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors ${
        active
          ? "border-brand-clay bg-selected-clay/70 ring-1 ring-brand-clay/30"
          : "border-border bg-card hover:border-brand-clay/50 hover:bg-muted/40"
      }`}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-selected-clay/60 text-warm-clay">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-foreground">
            {receipt.title}
          </span>
          <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[9.5px]">
            {typeLabel}
          </Badge>
        </span>
        <span className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
          Open Artifacts · 点击实时编辑、批注回传与多格式导出
        </span>
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
      />
    </button>
  )
}
