import { defineConfig } from "vite"

const port = Number(process.env.VITE_PORT ?? 43102)
const apiTarget = process.env.VITE_API_TARGET ?? "http://127.0.0.1:43101"

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port,
    strictPort: true,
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
