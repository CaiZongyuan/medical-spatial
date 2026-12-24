# Medical Spatial Host

Node 24 上的本地嵌入适配器（可脱离 Monorepo 独立安装，随 Web Studio 发布列车打包为 `@medical-spatial/host-*.tgz`）。React 入口支持 React 18 及以上，原生 DOM 入口不依赖 React，且浏览器入口严格零 `node:*` 依赖。

## Node 宿主

```ts
import { createStudioRuntime } from "@medical-spatial/host/runtime"

// 推荐：仓外独立安装，显式传入已安装的 Core 入口、Studio 静态包与 Python Worker
const runtime = createStudioRuntime({
  serverEntry: "/path/to/node_modules/@medical-spatial/server/dist/service-manager.js",
  webDir: "/path/to/studio-web-v1.0",
  workerCommand: "/path/to/venv/bin/python",
  workerArgs: ["-m", "medical_spatial_engine.worker"],
  leaseTtlMs: 5 * 60 * 1000,
})

const lease = await runtime.acquire({
  workspaceDir,
  parentOrigin,
  readOnly: false,
  // 默认 "none"：绝不静默写入合成体模；如需演示例子需显式传入 "synthetic-phantom"
})
```

开发环境下也向后兼容传入 `{ root }` 自动解析 `apps/server/dist/service-manager.js` 与 `apps/studio/dist`。

- 宿主在已验证登录、角色与请求来源的 POST 处理器中调用 `open` 或 `acquire`。
- `readOnly: true` 不会向空工作空间写入任何文件，并签发严格只读令牌，直调 Core 写接口独立返回 HTTP `403`。
- 使用 `acquire` 时需按心跳周期调用 `runtime.renewLease(workspaceDir, leaseId)`；租约到期或全部 `release` 后自动回收子进程，防止调用方崩溃泄漏。
- 宿主退出时等待 `await runtime.shutdown()`。

## 浏览器

```tsx
import { MedicalSpatial } from "@medical-spatial/host/react"

async function connect(signal: AbortSignal) {
  const res = await fetch("/session", { method: "POST", signal })
  if (!res.ok) throw new Error("Session unavailable")
  return res.json()
}

<MedicalSpatial connect={connect} permissions={["read", "navigate"]} onTools={register} />
```

原生 DOM 使用 `mountStudio(container, options)`，返回完整嵌入命令句柄：`open`、`view`、`operate`、`focusComment`、`closeCheck`、`dispose` 及 `dirty`，并在失败时抛出保留 `code`、`message`、`retryable`、`commandType` 的 `StudioEmbedError`。React 组件对 `files` 做稳定键比较，父组件重渲染传入同内容新数组不会重建 iframe。

## Agent

通过 `onTools` 替换当前会话工具列表，卸载时收到空数组。默认无工具，`read` 开启 `medical_view`，`navigate` 允许 1-based 切片导航与 `medical_display`，`compute` 在可写工作台开启 `medical_compute`（`volume` / `reconstruct`）。独立注册可从 `@medical-spatial/host/agent` 导入 `createMedicalTools(viewer, permissions)`。
