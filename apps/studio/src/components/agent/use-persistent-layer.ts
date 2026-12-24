import * as React from "react"
import { bindPersistentLayer } from "@ui-sdk/core"

export function usePersistentLayer<T extends HTMLElement>(
  ref: React.RefObject<T | null>,
  options: { readonly active?: boolean; readonly topLayer?: boolean } = {},
): void {
  const active = options.active ?? true
  const topLayer = options.topLayer ?? false

  React.useEffect(() => {
    if (!active) return
    const el = ref.current
    if (!el) return

    // Top-layer popovers throw InvalidStateError if already toggled or unsupported in synthetic DOM.
    if (topLayer && typeof el.showPopover === "function") {
      try {
        el.showPopover()
      } catch {
      }
    }

    const release = bindPersistentLayer(el)
    return () => {
      release()
      if (topLayer && typeof el.hidePopover === "function") {
        try {
          el.hidePopover()
        } catch {
        }
      }
    }
  }, [ref, active, topLayer])
}
