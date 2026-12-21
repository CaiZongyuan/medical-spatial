# Medical Spatial 的智能体接入与影像工作流

2026-12-21 · 代码基线 `f2e1c82`。研究问题是怎样让同一条测量在无界面 Agent、原生 Viewer 和 Studio 中可调用、可追溯、可复核，同时控制发现开销与视口内存。建议先把投递认领和任务工具定义补齐，再用一次跨入口测距验证交互层的复用边界。

## 发现能力需要传多少数据

在两个权限组合下，`workspace.inspect` 的 `availableOperationIds` 与授权目录逐项同序相等。建议宿主首次连接读取该列表，再与任务意图、资源权限、会话能力取交集。已知操作按需取详情，切换工作区或授权变化时重新发现。执行时仍由 Core 复验。单操作详情路由只做身份认证和注册表查询，执行权以调用时的校验结果为准。[授权过滤](../../packages/core/src/operation-registry.ts#L837-L877) · [工作空间检查](../../packages/core/src/operation-registry.ts#L2228-L2268) · [HTTP 列表与详情](../../apps/server/src/app.ts#L770-L846)

| 空工作空间实测 | 影像读取 | 影像读写 |
| --- | ---: | ---: |
| 全目录，103 项 | 1,573,071 B | 1,573,071 B |
| 授权操作数 | 38 | 77 |
| 授权目录，含完整 schema | 514,190 B | 1,144,884 B |
| 工作空间检查，含可用 ID | 2,352 B | 3,125 B |
| 单条 image.slice 描述符 | 24,934 B | 24,934 B |
| 单条 spatial.distance 描述符 | 权限范围外 | 18,636 B |

口径为本地回环 HTTP 成功响应体解码后的字节数，包含 JSON 外层。两种响应提供的信息量不同。以上数值仅用于决定首次发现时取哪些信息，模型上下文、压缩流量及端到端延迟需单独测量。工作空间检查还含项目摘要，项目数和名称长度会影响大小。若宿主缺少工作空间读取权，应沿用其授权项目的发现范围。[项目检查](../../packages/core/src/operation-registry.ts#L2163-L2225)

复现时使用临时空工作空间、随机回环端口、`persistentWorker: false` 和两个独立 CLI 身份。读者授予 WORKSPACE_READ、ARTIFACT_READ、ASSET_READ。写者另授予 WORKSPACE_WRITE、PROJECT_WRITE、ARTIFACT_WRITE、EVENTS_READ。两者限定同一工作空间和一个项目 ID。参照[服务启动样例](../../apps/server/tests/operations-api.test.ts#L123-L168)和[权限组合](../../apps/server/tests/spatial-distance-api.test.ts#L436-L464)，跳过预创建示例项目，分别请求以下公开入口。用 `(await response.arrayBuffer()).byteLength`统计字节，核对两份操作 ID 数组。

~~~http
GET /v1/operations
GET /v1/operations?authorized=true
POST /v1/operations/workspace.inspect
Content-Type: application/json

{"workspaceId":"ws-local-catalog","input":{"includeJobs":false,"projectLimit":1}}

GET /v1/operations/image.slice
GET /v1/operations/spatial.distance
~~~

## 借鉴 Open Artifacts，把空间询问交给正确的会话

### 从服务发现到工具调用

Open Artifacts 的 stdio 桥负责启动本地服务、读取凭据和断线重连。宿主通过 `hello` 声明能力，再用 `session.attach` 登记会话。原生工具宿主向服务索取 `Artifact`、`ArtifactData`、`ArtifactComments` 三个工具的定义，把说明和输入模式交给模型，执行时由宿主附上会话和工作区。服务据此判断权限和后续评论的去向。[桥接协议](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating/non-node.md?plain=1#L24-L54) · [工具与调用者](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating/tools.md?plain=1#L8-L44) · [注册示例](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/examples/harness-node/tools.mjs#L10-L20)

Medical Spatial Core 已原子发布工作区发现记录。Python SDK 拒绝记录中的凭据字段，并向 `/v1/health` 发送版本信息。宿主可通过 `GET /v1/operations?authorized=true` 查询获准操作，取得权限、幂等要求和输入输出 JSON Schema。[服务记录](../../packages/core/src/service-lock.ts#L535-L558) · [发现与探测](../../packages/sdk-python/src/medical_spatial/discovery.py#L47-L121) · [操作发现](../../apps/server/src/app.ts#L770-L819) · [描述符](../../packages/contracts/src/operations.ts#L34-L46)

信息在交给模型时丢失了。Studio 按任务意图和实时界面权限筛选工具，Agent SDK 的 `ToolDescriptor` 只传名称、说明、副作用、审批和幂等信息。建议先为 `image.slice` 和 `comment.reply` 补上模型可填的参数模式，由宿主注入固定修订、会话与授权标识。这样模型能查到切片索引和回复参数，宿主仍能独立控制操作范围。[工具筛选](../../apps/studio/src/ui-bridge/tool-registry.ts#L1516-L1556) · [工具定义](../../packages/agent-sdk/src/ports.ts#L127-L145) · [运行时映射](../../packages/agent-sdk/src/session-runtime.ts#L758-L765)

### 断线后谁能继续处理评论

用户圈出病灶并发送“这里是否漏分割”后，最先需要知道谁收到了请求。Open Artifacts 按请求 ID 记录状态，`waiting` 表示还在排队，`taken` 表示会话已接收，`done` 只表示该轮对话结束。Studio 应沿用 Core 的投递状态显示认领进度，把回复、候选修订和人工审批分别关联到原评论。这样即使助手在生成候选后中断，用户仍能看出哪一步需要继续。[请求状态](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating/wake.md?plain=1#L75-L98) · [投递详情](../../packages/core/src/comment-operations.ts#L2828-L2833) · [审批权限](../../apps/studio/src/ui-bridge/contracts.ts#L47-L66)

Open Artifacts 优先向所属会话发送 `wake.deliver`，离线时放进收件箱，重连后随会话重新挂接交付。示例宿主只把所有者本人的请求作为用户消息，协作者评论和后台任务完成事件作为通知。归属变更时，路由器迁移尚未领取的页面请求和评论，连交接期间退回的消息也会重新查找归属。后台任务结果仍回到发起会话。[投递顺序](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating/wake.md?plain=1#L28-L51) · [来源判断](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/examples/harness-node/wakes.mjs#L1-L12) · [迁移条件](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/packages/daemon/src/wake.ts#L130-L134) · [交接实现](https://github.com/JimLiu/open-artifact/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/packages/daemon/src/wake.ts#L355-L401)

Medical Spatial 更适合按单次投递交接。同一分割上可以同时存在只读询问和限定 ROI 的编辑请求。Studio 允许操作者为待认领投递填写新会话 ID。Core 只改派 `pending` 记录，保留已认领或已回复的进度。现有 HTTP 与 CLI 用例要求旧会话认领、回复均返回 409，新会话即使换幂等键重复认领也拿到原回执。[发送入口](../../apps/studio/src/components/StudyWorkspaceView.tsx#L2592-L2618) · [改派界面](../../apps/studio/src/components/SpatialCommentPanel.tsx#L824-L852) · [改派契约](../../packages/core/src/comment-operations.ts#L2742-L2749) · [跨客户端用例](../../apps/server/tests/comment-delivery-api.test.ts#L515-L601)

**优先修正认领失败后的执行路径。** Studio Pi 编排器遇到 `claimed` 或 `replied` 就跳过认领，未核对认领会话。它还会吞掉所有认领异常，继续尝试创建 Research Run。建议宿主重连时按目标会话查询待办，收到唤醒后用 `deliveryId` 向 Core 核实认领结果。只有本会话取得有效认领回执才继续，已回复时展示原结果。验收时让旧会话在改派后重连，检查它发出的创建运行请求数为零，新会话重复收到提醒后只产生一条运行记录。[Pi 编排路径](../../apps/studio/src/lib/studio-pi-orchestrator.ts#L1294-L1345) · [待办过滤](../../packages/core/src/comment-operations.ts#L2919-L2926) · [既有运行去重](../../apps/studio/src/lib/studio-pi-orchestrator.ts#L1251-L1292)

### 认领失败的复现实验

在内存中使用[现有 Studio Pi 测试替身](../../apps/studio/tests/studio-pi-bridge.test.tsx#L40-L240)，每次新建 ask 会话并确保找不到已完成运行。在 `runs.create` 入口记一次请求并主动终止。四种输入都触发了一次创建尝试。实验证实宿主侧会继续发送请求，服务端是否接受还取决于项目、授权与投递绑定校验。[运行绑定](../../packages/core/src/run-operations.ts#L635-L758)

| 注入的投递状态 | 观察到的调用 | 建议行为 |
| --- | --- | --- |
| pending，认领返回 409 | inspect → claim → runs.create | 重读归属，已改派则结束旧任务 |
| claimed，认领方为另一会话 | inspect → runs.create | 停止并展示归属 |
| replied，原会话已回复 | inspect → runs.create | 展示原回复与历史 |
| 查询失败，随后认领返回 503 | inspect → claim → runs.create | 等待恢复后按原投递查询，避免重复执行 |

## 从 OHIF、Cornerstone3D 到一条可复核的距离测量

OHIF 纵向阅片模式在基本布局上组合序列列表、追踪视口、分割与测量面板。长度映射读取注释端点、图像、序列、参考系、可见性和缓存统计，并依赖 DisplaySet 服务解析图像。Medical Spatial 可借鉴这个映射层，用固定资源引用和项目 ID 标识来源，同时兼容缺少 DICOM UID 的 NIfTI。建议让研究目录提供可用模式，打开研究后由当前检查与授权决定可用工具。[OHIF 模式](https://github.com/OHIF/Viewers/blob/83e374ba47df126ff0987806ee55ddeae9fdc75d/modes/longitudinal/src/index.ts#L16-L46) · [长度映射](https://github.com/OHIF/Viewers/blob/83e374ba47df126ff0987806ee55ddeae9fdc75d/extensions/cornerstone/src/utils/measurementServiceMappings/Length.ts#L16-L93)

| 入口 | 当前实现 | 建议的最小验证 |
| --- | --- | --- |
| 原生 Viewer | 首帧前分配整卷缓冲，MPR 就绪后使用 Cornerstone 本地卷，另有 Canvas 回退。[分配与首帧](../../packages/imaging/src/viewer-controller.ts#L2104-L2205) · [共享卷](../../packages/imaging/src/viewer-controller.ts#L2857-L2930) | 在引擎内部按需创建 ToolGroup 并绑定现有 viewportId 与 renderingEngineId。按当前视口能力启用长度工具，卸载时解除事件、工具与缓存。比较首次阅片、首次测量、切换检查后的驻留内存。[ToolGroup](https://github.com/cornerstonejs/cornerstone3D/blob/48fccf0f4e9d234bc4791e904634187f6d8795b3/packages/tools/src/store/ToolGroupManager/ToolGroup.ts#L200-L238) |
| Studio | 三平面视口通过 Canvas 2D 绘图和处理指针，已有 LPS 端点投影与正式距离控制器。[绘制](../../apps/studio/src/components/MedicalMprViewport.tsx#L347-L375) · [距离覆盖层](../../apps/studio/src/components/MedicalMprViewport.tsx#L895-L926) · [计算入口](../../apps/studio/src/lib/studio-geometry-controller.ts#L676-L739) | 复用现有坐标变换和控制器，接入点选端点。工具栏与右侧结果面板共享同一测量引用。避免为工具单独创建第二份体数据 |
| 无界面 Agent | Core 已提供点标记、点距、表面距和检查结果。Studio Pi 当前按意图注册观察、回复、草稿等工具。[距离合同](../../packages/contracts/src/spatial-distance.ts#L209-L268) · [操作注册](../../packages/core/src/distance-operations.ts#L1048-L1106) · [宿主工具](../../apps/studio/src/ui-bridge/tool-registry.ts#L511-L895) | 对已授权的写入任务显式开放正式测距。只读任务读取已有结果。端点、方法、单位和来源修订随结果返回，用户需要复核时按引用打开对应视图 |

### 复用时的三个约束

1. **匹配版本。** 本地 imaging 锁定 Core 5.29.5。调研的 OHIF 扩展及 Cornerstone Tools 源码使用 5.29.8，Tools 的 peer 依赖精确匹配 Core。查询 npm 发布元数据确认 Tools 5.29.5 配套 Core 5.29.5，建议先在隔离样例试用该组合。此次仅核对版本与源码，尚待实测打包增量、DOM 事件冲突及 WebGL 性能。[本地依赖](../../packages/imaging/package.json#L44-L47) · [OHIF 依赖](https://github.com/OHIF/Viewers/blob/83e374ba47df126ff0987806ee55ddeae9fdc75d/extensions/cornerstone/package.json#L69-L73) · [Tools 依赖](https://github.com/cornerstonejs/cornerstone3D/blob/48fccf0f4e9d234bc4791e904634187f6d8795b3/packages/tools/package.json#L132-L141) · [发布元数据](https://registry.npmjs.org/@cornerstonejs/tools/5.29.5)
2. **区分预览和正式成果。** LengthTool 从图像与端点计算校准单位和缓存长度。正式测量用原始端点和空间参考系调用 Core。需要追溯到影像修订时，先用 `annotation.createPoint` 为两个点指定 `referenceArtifact`，再用两个标记修订提交 `spatial.distance`。内联点仅携带坐标与参考系，单独使用时缺少影像修订绑定。两处标记和测量分步提交，重试沿用各步幂等键。[LengthTool](https://github.com/cornerstonejs/cornerstone3D/blob/48fccf0f4e9d234bc4791e904634187f6d8795b3/packages/tools/src/tools/annotation/LengthTool.ts#L783-L822) · [标记合同](../../packages/contracts/src/spatial-distance.ts#L87-L130) · [距离来源复核](../../packages/core/src/distance-operations.ts#L589-L608)
3. **首帧与内存分别验收。** 512 × 512 × 385 的 int16 缓冲容量为 192.5 MiB。推迟 MPR 仍会申请这块空间，实际驻留量与 GPU 占用另测。Agent 取证优先比较 `image.crop`、`image.slice` 与 `observation.bundle` 的请求次数、像素量和响应体积，单独验证其与已固定修订的一致性。[浏览器缓存计数](../../packages/imaging/src/viewer-controller.ts#L4354-L4399) · [复合观察验证](../../apps/server/tests/observation-bundle-api.test.ts#L394-L458)

## 建议开发次序与验收

1. 先为上述四种认领状态补充回归验证，再修正宿主分支。加入本会话认领成功及重复唤醒的正例。旧会话产生零次新建请求，新会话仅产生一次有效运行。
2. 用已有工作空间检查发现 ID，为模型附上任务内两种工具的可填字段。比较任务成功率、额外往返和实际传给模型的字节。分别验证只读回放、编辑授权、撤销与断线恢复。
3. 固定一个有已知 5 mm 距离的标志点对。由无界面脚本提交，Studio 和原生宿主分别打开同一结果。调窗、缩放与切换视口后核对两端坐标、单位和来源修订。另测跨参考系拒绝、重启回放及工具销毁。可复用[现有标志点用例](../../apps/server/tests/spatial-distance-api.test.ts#L419-L453)。

## 本轮验证记录

本机使用 Node 24.18.0。以下八个既有测试文件共 60 项通过。上面的目录字节探测和四种认领异常模拟另行运行。浏览器视觉与实际显存开销仍需在集成工具后测量。

~~~sh
pnpm --filter @medical-spatial/cli build
pnpm --filter @medical-spatial/server exec vitest run --maxWorkers=2 tests/operations-api.test.ts tests/comment-delivery-api.test.ts tests/spatial-distance-api.test.ts tests/observation-bundle-api.test.ts
pnpm --filter @medical-spatial/imaging exec vitest run tests/viewer-controller.test.ts tests/embed-editor.test.ts
pnpm --filter @medical-spatial/studio exec vitest run tests/studio-pi-bridge.test.tsx tests/comment-review-queue.test.tsx
~~~
