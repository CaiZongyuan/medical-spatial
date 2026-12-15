# 将可独立交付的影像 Core 作为主产品

Studio Web 工作台和未来的 ClinMesh 影像模块都需要阅片、标注和计算。Core 提供可独立运行的本地服务、公开操作契约、SDK、CLI 和可嵌入的影像交互包。宿主保留身份、场景导航、模型与会话管理，Core 负责医学资源、计算、授权校验和修订历史。

## 取舍

直接在 Studio 内实现工具会缩短首个界面原型的开发时间，但 ClinMesh 已有阅片入口、会话和模型管理，再引入 Studio 的应用状态会产生两套生命周期。采用公开契约需要提前投入跨入口测试，换来 Core 独立发布和宿主按需复用。Open Artifacts 将本地服务、工具接入和编辑器嵌入分层，提供了可借鉴的集成路径。[宿主集成指南](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating.md)

宿主可以直接调用 HTTP 或 SDK，也可以自行组合原生浏览器引擎，或嵌入 Studio 完整编辑器。前两条路径随 Core 独立交付。完整页面和 iframe 随 Web 工作台交付。ClinMesh 与 Studio 复用的模型发现、思考强度、上下文和会话能力在宿主侧逐步提取成共享 Agent SDK，影像工具通过 Medical SDK 调用 Core。

## 验证与演进

Alpha 1 用独立 CLI 和最小浏览器宿主打开同一份分割，比较修订、空间与体积。Alpha 2 用外部 Agent 走完提审。发布前在独立环境验证服务、嵌入包和第二种 Agent 接入，Studio 与 Pi 在宿主侧单独验收。验证待实施。若某个宿主需要不同的进程或页面封装，通过适配层更换传输与挂载方式，保留资源引用和操作协议。
