# Medical Spatial Host

Node 24 上的本地嵌入适配器。先在 Medical Spatial 源码根目录运行 `pnpm host:prepare`，构建 Core、Python 环境、Studio 和本地安装包。运行 `pnpm host:example` 验证独立工作台，初次启动生成合成 CT 和两个分割。示例仅限本机单用户，退出时按 Ctrl+C。

在宿主工程中使用 `pnpm add <安装包路径>` 安装生成的 tgz。Node 服务需要已准备好的 Medical Spatial 根目录。React 入口支持 React 18 及以上，原生 DOM 入口不依赖 React。

## Node 宿主

```ts
import { createStudioRuntime } from "@medical-spatial/host/runtime"
const runtime = createStudioRuntime({ root: process.env.MS_ROOT! })
const session = await runtime.open({ workspaceDir, parentOrigin })
```

宿主在已验证登录、角色、模块启用状态及请求来源的 POST 处理器中调用 open。按用户、工作空间和权限隔离 workspaceDir。parentOrigin 使用宿主信任的 http://127.0.0.1 加端口。以 private, no-store 返回 session，禁止记录其内容。服务按目录复用，默认最多四个独立工作区，每个进程最长一小时。使用 open 时，最后一个使用者退出后调用 runtime.close(workspaceDir)。多个标签页可改用 runtime.acquire，按标签页保存返回的 leaseId。组件卸载后由同一授权接口调用 runtime.release(workspaceDir, leaseId)，最后一次释放三秒后关闭进程。宿主退出时等待 runtime.shutdown()。

## 浏览器

```tsx
import { MedicalSpatial } from "@medical-spatial/host/react"
async function connect(signal: AbortSignal) {
  const res = await fetch("/session", { method: "POST", signal })
  if (!res.ok) throw new Error("Session unavailable")
  return res.json()
}
const panel = <MedicalSpatial connect={connect} permissions={["read", "navigate"]} onTools={register} />
```

父容器需有高度。connect 使用稳定引用。files 可预填导入文件，提交由用户操作。onDirty 可用于保护正在保存的笔迹。原生 DOM 使用 `mountStudio(container, options)` 和 `dispose()`，参见 example.mjs。

## Agent

通过 onTools 替换当前会话的工具列表，卸载时会收到空数组。默认无工具，read 开启 medical_view 查询，navigate 另允许传入从 1 开始的 slice。返回值只含 slice 与 sliceCount。底层 viewer.view 使用从 0 开始的索引。支持扩展命令的工作台还提供 medical_display，用于切换 MPR、单平面和窗位。授权 compute 后，允许在可写工作台中使用 medical_compute，对当前选中分割执行 volume 或 reconstruct，计算结果保存到 Core。宿主需在每次调用时校验会话与角色，禁止向模型传递 session。用于独立注册时从 @medical-spatial/host/agent 导入 createMedicalTools(viewer, permissions)。
