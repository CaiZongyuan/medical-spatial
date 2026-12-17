import { resolve } from "node:path"
import { createInterface } from "node:readline"
import open from "open"
import { createClient } from "../packages/sdk/dist/index.js"
import { loadStudioExample } from "./studio-example.mjs"
import { ensureWorkspaceService, localBrowserCredential } from "../apps/server/dist/index.js"

const development = process.argv.includes("--dev")
const dev = development ? await import("../apps/studio/dev.mjs") : undefined

if (dev && process.env.VITE_API_TARGET) {
  await dev.startStudioDevServer(process.env.VITE_API_TARGET)
} else {
  await launchStudio()
}

async function launchStudio() {
  const service = await ensureWorkspaceService({
    workspaceDir: resolve(process.env.MS_WORKSPACE_DIR || ".scratch/research"),
    hostName: "medical-serve-web",
    host: "127.0.0.1",
    port: development ? Number(process.env.MS_SERVER_PORT ?? 0) : 0,
    mode: "standalone",
    persistentWorker: true,
    webDir: development ? undefined : resolve("apps/studio/dist"),
  })

  if (!service.isOwner) {
    console.error("This workspace is already running. Stop it with Ctrl+C in its terminal and retry.")
    process.exitCode = 1
    return
  }

  let vite
  try {
    vite = await dev?.startStudioDevServer(service.baseUrl)
  } catch (error) {
    await service.stop()
    throw error
  }
  const studioOrigin = vite ? new URL(vite.resolvedUrls.local[0]).origin : service.baseUrl
  const terminal = createInterface({ input: process.stdin })
  async function stop() {
    terminal.close()
    await Promise.all([vite?.close(), service.stop()])
  }
  terminal.once("SIGINT", stop)
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)

  const { token } = service.authManager.issueCredential(
    localBrowserCredential([service.discovery.workspaceId], studioOrigin),
  )
  const worker = await service.runtime.workerManager.probe()
  console.log("Medical Spatial Studio · Worker " + worker.status)
  let initialStudy
  if (!process.env.MS_WORKSPACE_DIR && worker.status === "ok") {
    const client = createClient({
      baseUrl: service.baseUrl,
      origin: studioOrigin,
      workspaceId: service.discovery.workspaceId,
      sessionToken: token,
    })
    try {
      initialStudy = await loadStudioExample(client, resolve(".scratch/data/tcia-crlm"))
    } catch (error) {
      console.warn("TCIA sample import failed. Check the case files and restart.", error.code ?? "")
    }
  }

  async function openStudio() {
    // Fragments stay in the browser. Studio clears this one during bootstrap.
    try {
      const url = new URL(studioOrigin)
      if (initialStudy) url.search = initialStudy.toString()
      url.hash = "sessionToken=" + token
      await open(url.href)
      initialStudy = undefined
    } catch {
      console.error("Could not open the default browser. Press Enter to retry.")
    }
  }

  console.log("Press Enter to reopen Studio or Ctrl+C to stop.")
  terminal.on("line", openStudio)
  await openStudio()
}
