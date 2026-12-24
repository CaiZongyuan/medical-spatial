// Single-user loopback example. Use your host's authenticated route in a multi-user application.
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { createStudioRuntime } from "@medical-spatial/host/runtime"

const root = resolve(process.argv[2] ?? "../..")
const runtime = createStudioRuntime(
  process.env.MS_SERVER_ENTRY
    ? {
        serverEntry: process.env.MS_SERVER_ENTRY,
        webDir: process.env.MS_WEB_DIR,
        workerCommand: process.env.MS_WORKER_BIN,
      }
    : { root },
)
const workspaceDir = resolve(root, ".scratch/host-example")
const viewer = import.meta.resolve("@medical-spatial/host/viewer")
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Medical Spatial</title><style>html,body,main{height:100%;margin:0}</style>
<main>正在打开工作台…</main><script type="module">
import { mountStudio } from "/viewer.js"
const container = document.querySelector("main")
container.replaceChildren()
const studio = mountStudio(container, {
  async connect(signal) {
    const response = await fetch("/session", {method: "POST", signal})
    if (!response.ok) throw new Error("Studio unavailable")
    return response.json()
  },
  permissions: ["read", "navigate"],
  onTools(tools) { window.medicalTools = tools },
  onStatus(status) {
    if (status === "failed") container.textContent = "请检查 Medical Spatial 安装目录。"
  }
})
window.addEventListener("pagehide", () => studio.dispose(), {once:true})
</script></html>`

let parentOrigin
const server = createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store")
  response.setHeader("Content-Security-Policy", "frame-ancestors 'none'")
  if ("http://" + request.headers.host !== parentOrigin) return response.writeHead(403).end()
  try {
    if (request.url === "/session" && request.method === "POST" && request.headers.origin === parentOrigin) {
      const session = await runtime.open({
        workspaceDir,
        parentOrigin,
        seedFixture: "synthetic-phantom",
      })
      return response.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify(session))
    }
    if (request.url === "/") return response.writeHead(200, {"Content-Type":"text/html"}).end(html)
    if (["/viewer.js", "/session.js", "/agent.js"].includes(request.url)) {
      const source = await readFile(new URL("." + request.url, viewer))
      return response.writeHead(200, {"Content-Type":"text/javascript"}).end(source)
    }
    response.writeHead(404).end()
  } catch { response.writeHead(503).end() }
})
server.listen(0, "127.0.0.1", () => {
  parentOrigin = "http://127.0.0.1:" + server.address().port
  console.log(parentOrigin)
})
async function stop() {
  server.close()
  server.closeAllConnections()
  await runtime.shutdown()
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
process.once("disconnect", stop)
