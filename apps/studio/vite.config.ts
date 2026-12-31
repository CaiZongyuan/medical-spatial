import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

const port = Number(process.env.VITE_PORT ?? 43103)
const apiTarget = process.env.VITE_API_TARGET ?? "http://127.0.0.1:43101"

/**
 * Mark top-level `Object.freeze(...)` calls inside `@openartifactsai/protocol` as pure
 * so Vite/Rolldown tree-shakes unused provider URL tables out of the offline Studio bundle.
 */
function markOpenArtifactsProtocolFreezePure(): Plugin {
  return {
    name: "ms-openartifacts-protocol-pure-freeze",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.replaceAll("\\", "/")
      if (!normalized.includes("/@openartifactsai/protocol/")) return null
      if (!code.includes("Object.freeze(")) return null
      return {
        code: code.replaceAll("Object.freeze(", "/*#__PURE__*/ Object.freeze("),
        map: null,
      }
    },
  }
}

export default defineConfig({
  plugins: [markOpenArtifactsProtocolFreezePure(), react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
      events: resolve(import.meta.dirname, "../../packages/imaging/src/shims/events.ts"),
    },
  },
  server: {
    host: "127.0.0.1",
    port,
    strictPort: true,
    fs: {
      allow: [
        import.meta.dirname,
        resolve(import.meta.dirname, "../../packages"),
        resolve(import.meta.dirname, "../../node_modules"),
      ],
    },
    proxy: {
      "/v1": {
        target: apiTarget,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: "127.0.0.1",
    port,
    strictPort: true,
  },
})
