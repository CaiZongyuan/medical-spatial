import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import open from "open"
import { ensureWorkspaceService, localBrowserCredential } from "../apps/server/dist/index.js"

const development = process.argv.includes("--dev")
const dev = development ? await import("../apps/studio/dev.mjs") : undefined

if (dev && process.env.VITE_API_TARGET) {
  await dev.startStudioDevServer(process.env.VITE_API_TARGET)
} else {
  await launchStudio()
}

async function launchStudio() {
  const defaultCaseRoot = resolve("examples/liver-ai-workbench/cases")
  const caseRoots = process.env.MS_CASE_ROOTS
    ? process.env.MS_CASE_ROOTS.split(",").map((s) => resolve(s.trim())).filter(Boolean)
    : existsSync(defaultCaseRoot)
      ? [defaultCaseRoot]
      : []

  const service = await ensureWorkspaceService({
    workspaceDir: resolve(process.env.MS_WORKSPACE_DIR || ".scratch/research"),
    hostName: "medical-serve-web",
    host: "127.0.0.1",
    port: development ? Number(process.env.MS_SERVER_PORT ?? 0) : 0,
    mode: "standalone",
    persistentWorker: true,
    autoPrepareDefaultCase:
      process.env.MS_AUTO_PREPARE_DEFAULT_CASE !== "0" &&
      process.env.MS_AUTO_PREPARE_DEFAULT_CASE?.toLowerCase() !== "false",
    caseRoots,
    caseBundlesDir: resolve(".scratch/liver-ai-bundles"),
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
  let aiSummary = caseRoots.length > 0 ? "Research Directory enabled (AI scripts active)" : "Research Directory enabled"
  try {
    const res = await fetch(`${service.baseUrl}/v1/cases/models`, {
      headers: { "X-MS-Session": token, Accept: "application/json" },
    })
    if (res.ok) {
      const body = await res.json()
      const rt = body?.data?.runtime
      const models = Array.isArray(body?.data?.models) ? body.data.models : []
      if (rt) {
        const cached = models.filter((m) => m.weightsReady).length
        aiSummary = rt.totalsegmentatorInstalled
          ? `AI Runtime ready (${rt.gpuName ?? "CPU"}, ${cached}/${models.length} weights cached)`
          : "AI Runtime base (click '一键安装 AI 环境' in Studio or run `pnpm ai:sync`)"
      }
    }
  } catch {
    // non-fatal banner probe
  }
  console.log(
    `Medical Spatial Studio · Worker ${worker.status} · ${aiSummary}`,
  )

  async function openStudio() {
    // Fragments stay in the browser. Studio clears this one during bootstrap.
    try {
      const url = new URL(studioOrigin)
      url.hash = "sessionToken=" + token
      await open(url.href)
    } catch {
      console.error("Could not open the default browser. Press Enter to retry.")
    }
  }

  console.log("Press Enter to reopen Studio or Ctrl+C to stop.")
  terminal.on("line", openStudio)
  await openStudio()
}
