export type EmbedAnnotationToolsModule = typeof import("./embed-editor.js")

let cachedToolsPromise: Promise<EmbedAnnotationToolsModule> | null = null

/**
 * On-demand dynamic loader for the pure-vanilla embeddable annotation editor.
 * Allows an empty/minimal host page to render first and load annotation editing
 * code strictly when the user enters edit mode (zero React, zero Studio, zero Node).
 * Transient import failures clear the cached promise so callers can retry cleanly.
 */
export function loadEmbedAnnotationTools(): Promise<EmbedAnnotationToolsModule> {
  if (!cachedToolsPromise) {
    cachedToolsPromise = import("./embed-editor.js").catch((err) => {
      cachedToolsPromise = null
      throw err
    })
  }
  return cachedToolsPromise
}
