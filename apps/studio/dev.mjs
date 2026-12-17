import { createServer } from "vite"

export async function startStudioDevServer(apiTarget) {
  const server = await createServer({
    root: import.meta.dirname,
    server: {
      strictPort: Boolean(process.env.VITE_PORT),
      proxy: { "/v1": { target: apiTarget, changeOrigin: false } },
    },
  })
  try {
    await server.listen()
    server.printUrls()
    return server
  } catch (error) {
    await server.close()
    throw error
  }
}
