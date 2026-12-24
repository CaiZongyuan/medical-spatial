# Medical Spatial v2 架构审计与参考项目一手调研报告

2026-12-23 · 基线提交 `2a0f58f`（含 `ce0c4eb`）· 本报告汇总面向 Phase 1–4 开发的五路并行源码调研结果，覆盖仓库当前实现、本地 `.references/` 全部 7 个上游参考项目及锁定 Python 运行时（`SimpleITK 2.5.8`、`VTK 9.7.2`、`NumPy 2.5.5`、`pydicom 3.0.2`、`zstandard 0.26.0`）的实证核查。所有结论均附一手源码位置与验证依据，为[详细实施方案](../implementation-plan-v2.md)提供技术背书。

---

## 1. 现状代码审计：必须先修的安全、架构与可靠性缺陷

在合入 `ce0c4eb`（`packages/host`、`ct-stack`）与 `2a0f58f`（内置 `uv` AI 推理、空间优先 UI 重塑、ClinMesh 风格实时 Agent 侧栏）后，仓库暴露出以下经源码定位的真实缺口，需要在 Phase 1–3 中按优先级收口：

### 1.1 安全与边界缺口（P0 优先加固）

| 类别 | 一手源码定位 | 问题描述与影响 |
| --- | --- | --- |
| **AI 推理接口越权与过度授权** | `apps/server/src/app.ts:4844-4887` | `POST /v1/cases/models/segment` 仅查 `WORKSPACE_WRITE` + `ARTIFACT_WRITE`，**漏查 `isProjectAllowed(principal, targetWs, body.projectId)`**，且为子进程签发包含 `Object.values(SERVICE_PERMISSIONS)`（含 `REVIEW_APPROVE` 与 `WORKSPACE_ADMIN`）的临时令牌。 |
| **本地路径泄露** | `apps/server/src/case-runner.ts:749-751, 907` | 配置写入 `.scratch/liver-ai-bundles/workbench-config.json`，`GET /v1/cases/models` 原样返回 `config`（含 `atlasDir`/`weightsDir`），若含本机绝对路径将违反 `AGENTS.md §6` 隐私红线。 |
| **宿主只读模式仅限前端拦阻** | `scripts/studio-worker.mjs:148-165`；`packages/host/src/viewer.ts:96, 108` | `studio-worker.mjs` 始终签发完整读写+审批权限令牌，`readOnly` 仅在浏览器端禁用按钮，违反 Core D03 后端独立拒绝写入（HTTP 403）的契约。 |
| **`@medical-spatial/host` 缺少依赖边界检查** | `scripts/check-deps.mjs:163-175` | `getForbiddenPatterns` 对 `@medical-spatial/host` 返回 `[]`，无法自动拦截对 `hono`/`server`/`node:sqlite`/`studio` 的违规依赖。 |
| **实时视觉 Agent 绕过外发策略与 DOM 白名单** | `apps/studio/src/components/StudioClinMeshAgentSidebar.tsx:1904-1945`；`apps/studio/src/lib/studio-agent-orchestration.ts:237-276` | `vision_inspect_slice` 将 CT PNG 直接附入对话，未校验 `EgressAuthorizationPolicy.allowCloudImages` 与 `ViewShareGrant.modelPixelAccessAuthorized`；`ui_click_control` 通过任意文本匹配点击可见 DOM 按钮，缺少 `@ui-sdk` 确认门与语义边界。 |

### 1.2 双轨 Agent 与 AI 执行流断层

| 断层 | 一手源码定位 | 现状与根因 |
| --- | --- | --- |
| **Studio 存在两套割裂的 Agent 运行时** | (a) `packages/agent-sdk/src/session-runtime.ts:131-1726` + `apps/studio/src/lib/studio-pi-orchestrator.ts` + `apps/studio/src/ui-bridge/tool-registry.ts`<br>(b) `apps/server/src/agent-llm-runtime.ts` + `apps/studio/src/components/StudioClinMeshAgentSidebar.tsx:238-246, 1900-2550` + `studio-agent-orchestration.ts:391-723` | 轨道 (a) 拥有完整持久会话、Core 回执预检、权限/外发治理、Epoch 刷新与 `ResearchRun` 绑定，但无真实流式 LLM 驱动且 `ToolDescriptor`（`packages/agent-sdk/src/ports.ts:138-144`）丢弃了参数 JSON Schema；轨道 (b) 拥有生产级多协议 SSE 代理、本地 CLI 服务商发现与加密 BYOK，但会话存在 React 内存态（刷新即丢）、每轮全量下发 25 个静态工具、空间评论“询问助手”绕过 Core `comment.send`/`claimDelivery`/`ResearchRun`。 |
| **投递认领 4 种故障均会误建 Run** | `apps/studio/src/lib/studio-pi-orchestrator.ts:1247-1347`；`packages/core/src/store.ts:17155-17175` | (1) `runs.list` 错误被 `.catch(() => ({ items: [] }))` 静默吞掉；(2) `inspectDelivery` 见 `claimed`/`replied` 不核对 `claimedBySessionId` 即跳过认领并继续 `runs.create`；(3) `claimDelivery` 的 `409`/`503` 被空 `catch {}` 吞掉；(4) `pi-claim-${deliveryId}` 未包含 `sessionId`，同 `actorId` 双会话竞争会触发 `409 IDEMPOTENCY_CONFLICT` 而非 `409 REVISION_CONFLICT`。 |
| **评论授权集漏掉测距操作** | `packages/core/src/comment-operations.ts:110-145` | `ASK_ALLOWED_OPERATIONS` 与 `EDIT_ALLOWED_OPERATIONS` 均未包含 `annotation.createPoint`、`spatial.distance`、`spatial.inspectDistance`，导致带评论授权的 Agent 无法执行 Phase 3 测距任务。 |
| **专用 AI 推理游离于 Core 之外** | `apps/server/src/case-runner.ts:94-157, 276-277, 734-745`；`examples/liver-ai-workbench/cases/scripts/run_study_segment.py:119-136`；`packages/core/src/algorithm-operations.ts:2077-2182` | (1) AI 任务存内存 `Map`，重启丢失且不入 `OperationRegistry`/SQLite/SSE；(2) `run_study_segment.py` 走 `nifti.importMask` 而非 `algorithm.submitResult`，根因是 `algorithm.submitResult` 目前仅支持单对象（`segmentCount: 1`），无法原子提交多器官/多病灶掩膜；(3) `case0007` 合法 0 体素空预测会抛 `RuntimeError`；(4) 缺 GPU 互斥队列、Windows `cancelJob()` 仅杀 `uv.exe` 遗留孤儿 `python.exe`、复合模型权重校验只查单个 dataset 前缀、目录遗漏 `Dataset591`（`liver_lesions`）。 |

### 1.3 Studio 界面、案例库、影像引擎与宿主嵌入缺口

| 模块 | 一手源码定位 | 现状与根因 |
| --- | --- | --- |
| **研究首页与跨端口续看** | `scripts/start-studio.mjs:89-93`；`apps/studio/src/App.tsx:480-523`；`apps/studio/src/components/CaseDirectoryView.tsx`；`apps/studio/src/lib/studio-storage.ts:20, 310-405` | 启动器在存在 `caseRoots` 时直跳 `?view=cases` 开发者脚本视图；普通重启会跳过首页；最近检查仅存浏览器 `localStorage`，但启动器默认随机端口（`port: 0`），换端口即丢失续看记录。 |
| **2D/3D 显隐耦合与选主不透明 bug** | `packages/contracts/src/scene.ts:22-29`；`apps/studio/src/components/Surface3DPanel.tsx:182-186` | `SceneSegmentAppearanceSchema` 仅含 `{ segmentId, visible, opacity }`，缺颜色与 3D 独立覆盖；`Surface3DPanel` 强行对选中主对象应用 `Math.max(0.75, opacity)`，导致选中半透明肝脏时反而变不透明挡住内部血管/肿瘤。 |
| **Studio 缺少多分割叠加对比与交互测距** | `apps/studio/src/components/StudyWorkspaceView.tsx:438-454, 5605-5621`；`apps/studio/src/components/MedicalMprViewport.tsx:933-973` | 一次仅能激活 1 个分割（难以直接叠加对比 `SEG Ref` vs `AI 008` vs `AI 591`）；`MedicalMprViewport` 仅渲染已有距离叠加层，缺少鼠标两点拾取交互。 |
| **整卷预分配与 2× 缓存重复** | `packages/imaging/src/viewer-controller.ts:2104-2105, 2418, 2842-2855`；`apps/studio/src/lib/studio-volume-store.ts:272-274`；`packages/imaging/src/ct-stack.ts` | `ViewerController.open()` 即使在 `2d-only`/`hydrateMpr: false` 下也立即分配整卷（512×512×385 int16 = **192.5 MiB**）；且 `SliceFetchScheduler.cache`（默认上限 768 MiB）与 `sharedVolumeData` 同时保留完整切片拷贝，导致 MPR 稳态占用 **385 MiB（2× 重复）**。 |
| **`packages/host` 耦合 Monorepo 与生命周期缺口** | `packages/host/src/runtime.ts:44, 91-97`；`scripts/studio-worker.mjs:4-6, 79-109`；`packages/host/src/viewer.ts:53, 91-115`；`packages/host/src/react.ts:25` | `runtime.ts` 硬编码相对路径 fork `scripts/studio-worker.mjs`（无法在仓外独立安装包运行），且硬编码 `clinmesh-research` 名称并静默注入体模；`viewer.ts` 吞掉结构化错误、丢弃后续 `frameShown`/`revisionCommitted` 事件且未暴露 `operate`/`open`/`closeCheck`；`acquire()` 缺少租约心跳 TTL；`react.ts` 的 `files` 依赖会导致重渲染反复重建 iframe。 |
| **UI SDK Agent Bridge 未接入 & Top-Layer 遮挡** | `apps/studio/package.json:24-25`；`apps/studio/src/components/agent/StudioAgentPresenceOverlay.tsx:31-87` | 已安装 `@ui-sdk/core@0.1.0-beta.25` 与 `@ui-sdk/react`，但未调用 `@ui-sdk/react/agent` 的 `createAgent`；弹窗进入浏览器 top layer 时会盖住 `z-index: 42` 的停止悬浮条（需用 `@ui-sdk/core` 的 `bindPersistentLayer`）。 |
| **CLI 与 Skill 发现开销过高** | `packages/cli/src/index.ts:5644`（10,343 行单文件）；`skills/medical-spatial/SKILL.md:25` | `SKILL.md` 第一步引导 Agent 执行 `medical operations list --authorized --json`，直接向上下文灌入 **1.14 MB**；且 `exec`、`scene`、`spatial split-by-plane`、`algorithm`、`nifti`、`export`、`project` 等已有 CLI 命令未在 Skill 文档化。 |

---

## 2. 上游参考项目（`.references/`）关键一手源码结论

### 2.1 Open Artifacts（`.references/open-artifact` `95e061f`）
- **单一请求账本**：`docs/integrating/wake.md:75-120` 规定每条评论/任务对应持久化状态机（`waiting` → `taken` → `done`/`stopped`/`failed`），UI 与适配器不靠事件顺序猜测归属。
- **改派与断线保护**：`packages/daemon/src/wake.ts:130-134, 355-445` 与 `packages/harness-kit/src/harness.ts:594-604, 759-777` 在改派时只迁移未认领项，后台任务归属原发起会话，派发失败回退收件箱；对应 Medical Spatial 按单次投递（`deliveryId`）原子认领与防覆写设计。
- **宿主注入上下文**：`docs/integrating/tools.md:8-44` 将极简模型可填参数交给 LLM，工作区、会话与权限由宿主在执行期绑定，直接指导我们的两阶段工具发现与 `ToolDescriptor` 投影。

### 2.2 OHIF（`.references/ohif-viewers` `83e374b`）
- **工作列表与模式分离**：`modes/longitudinal/src/index.ts:15-65` 将入口列表与阅片/专科模式解耦，按模式声明面板与工具集，支撑 Studio 以原型 C「研究目录」为统一首页、通过单一模块切换器按需进入专科工作流。
- **测量服务映射**：`extensions/cornerstone/src/utils/measurementServiceMappings/Length.ts:16-93` 将工具端点映射为业务实体；Medical Spatial 以固定 `ArtifactRef` + `frameId` 取代 OHIF 的 DICOM DisplaySet 依赖，使其同时兼容 DICOM 与 NIfTI。

### 2.3 Cornerstone3D（`.references/cornerstone3D` `48fccf0` vs 本地锁 `5.29.5`）
- **严格版本匹配**：`packages/tools/package.json:125-141` 对 `@cornerstonejs/core` 声明精确 peer 版本，本地原生 Viewer 实验必须锁定 **`@cornerstonejs/tools@5.29.5`**。其子路径导出声明 `"sideEffects": false`，需实测 Vite 8 / Rolldown 对 `lodash.get` CJS 互操作及打包体积增量。
- **预览与正式测距分离**：`LengthTool._calculateCachedStats()`（`LengthTool.ts:757-810`）仅在体素索引空间计算预览值；正式测距必须监听 `ANNOTATION_COMPLETED` 取患者 LPS 端点提交 Core `annotation.createPoint` + `spatial.distance`，并通过 `configuration.getTextLines` 区分 `Preview` 与 `Core [meas@rev]` 标签；已有 Core 测量可通过 `LengthTool.hydrate()`（`L133-180`）反向投影回原生视口。
- **关键 DOM 事件冲突**：`ViewerController.bindPlanePointerEvents()` 在 `hostEl` 上监听 `pointerdown`（早于 `mousedown`），而 `@cornerstonejs/tools` 在 `csEl` 上监听 `mousedown` 且内置 `DOUBLE_CLICK_TOLERANCE_MS = 400ms`（`mouseDownListener.ts:24, 154-201`）。必须引入 `activeInteractionMode: "crosshair" | "length"` 在测距时屏蔽左键十字线跳转。
- **销毁顺序红线**：`destroyToolGroup.ts:11-20` **不会清理全局标注状态**；释放时必须严格按序执行：`lengthTool.cancel(csEl)` → `annotation.state.removeAnnotation(uid)` → 移除事件监听 → `toolGroup.removeViewports(engine.id)` → `ToolGroupManager.destroyToolGroup(id)` → `renderingEngine.destroy()`，且不可在多实例共存时调用全局 `csTools.destroy()`。
- **体数据缓存**：`cache/cache.ts:49, 231-235, 314-316` 默认 3 GiB 且跳过带 `sharedCacheKey` 切片直到移除卷；`VoxelManager.getCompleteScalarDataArray()`（`L1551-1587`）会触发整卷拷贝，严禁在交互路径调用。

### 2.4 3D Slicer（`.references/Slicer` `b634cf4` / 核验版 `5.12.4`）
- **测距与控制点分离**：`Libs/MRML/Core/vtkMRMLMarkupsLineNode.cxx:43-58, 79-87` 将世界坐标控制点与长度测量分离，与 Core 的 `annotation.createPoint` + `spatial.distance` 完全一致。
- **物理毫米形态学**：`SegmentEditorMarginEffect.py:114, 165-204` 指出各向异性体素上盒式核在半径小于层距时失效，应采用带物理间距的距离变换（SDF）实现精确毫米级腐蚀/膨胀。
- **稀疏切片插值语义**：`SegmentEditorFillBetweenSlicesEffect.py:34-57` 仅填充空白中间层，严格不改写已标注关键层。

### 2.5 Liver Atlas（`.references/liver-atlas` `0e9ebb4` & `examples/liver-ai-workbench/CRLM.md`）
- **重叠病灶防重复计数**：`src/review-data.js:1-41` 与 `examples/liver-ai-workbench/src/liver_ai_workbench/spatial_analysis.py:157-169, 419-443` 验证多病灶标签存在嵌套重叠（Case 01 累计重叠误差达 15.13 mL），计算保留区病灶负荷前必须先对病灶列表求并集。
- **多模型互补与空预测事实**：`CRLM.md:10-27` 实测 TotalSegmentator `008 liver_vessels`（Dice 0.7260，假阳性低 0.60/例，但在 `case0007` 预测为空）与 `591 liver_lesions`（小病灶检出 77/142 远高于 008 的 47/142，但假阳性 2.75/例）具有显著互补性，支撑“多模型叠加对比 + 合法空预测诊断 + AI 候选进人审”的产品设计。

### 2.6 NiiVue（`.references/niivue` `63f1dbc`）与 FSL Python（`.references/fslpy` `6a5a9da`）
- **MRI 任意强度校准（`niivue`）**：`IntensityCalibration.ts:56-280` 在中心 50% 区域做 1001-bin 鲁棒 2%–98% 分位直方图（零体素 >60% 时自动忽略背景，适配去颅骨 MRI），对非 `uint8` 数据过滤异常 `cal_min=0, cal_max=255`（`ImageReaders/nii.ts:37-41`）；`ImageOrientation.ts:24-82` 提供斜采集角与剪切角（`maxShearDeg > 0.1°`）检测。Medical Spatial 应保留自身的 fail-closed 政策（拒绝缺仿射与 qform/sform 冲突），吸收其鲁棒窗宽与斜/剪切检测。
- **FLIRT 坐标矩阵转患者 LPS 精确公式（`fslpy`）**：由 `fsl/transform/flirt.py:21-152` 与 `fsl/data/image.py:536-590` 推导并验证——由于 $\det(\operatorname{diag}(-1,-1,1,1)) = +1$，影像手性判定 $\det(M_{3\times 3}) > 0$（neurological）在 RAS 与 LPS 中完全等价：
  - $S = \operatorname{diag}(s_x, s_y, s_z, 1)$；当 $\det(M_{3\times 3}) \le 0$（radiological）时 $T_{\text{vox}\to\text{fsl}} = S$；当 $\det(M_{3\times 3}) > 0$（neurological）时须对 X 轴翻转 $T_{\text{vox}\to\text{fsl}} = F_x S$，其中 $(F_x)_{0,0}=-1, (F_x)_{0,3}=(N_x - 1)s_x$。
  - 最终患者 LPS 变换：
    $$T_{\text{src}\to\text{ref, LPS}} = M_{\text{ref, LPS}}\, T_{\text{ref, vox}\to\text{fsl}}^{-1}\, A_{\text{FLIRT}}\, T_{\text{src, vox}\to\text{fsl}}\, M_{\text{src, LPS}}^{-1}$$
  - **关键陷阱**：T1（radiological）与 T2（neurological）混合手性配对若漏掉逐图像行列式判定，将发生静默左右脑镜像翻转！
- **FSL 许可与 WSL 边界**：`fslpy` 为 Apache-2.0，但 **FSL 可执行程序（`bet`/`flirt`）为非商业研究许可**；FSL 必须保持零 Core/Worker 依赖，仅以用户自装外部进程（Linux/macOS 或 Windows WSL2）运行，并严禁将 `/mnt/...` 或 `\\wsl$\...` 路径写入 Core 公开载荷；纯 15 行 NumPy FLIRT↔LPS 数学转换可直接内置，无 `fslpy` 依赖。

---

## 3. 锁定 Python 栈（`SimpleITK 2.5.8` + `VTK 9.7.2`）实证探测结果

在只读沙箱内对 `engine/spatial` 锁定环境的实测结论（避免了多个常见选型误区）：

1. **可用（零新增依赖）**：`BinaryErode/Dilate/Opening/Closing/Fillhole`、`SignedMaurerDistanceMap`（实测各向异性间距 `(0.7, 0.7, 2.5) mm` 精确）、`DanielssonDistanceMap`（直接输出 Voronoi 分区图，可零依赖实现 `vascular.territory`）、`ConnectedThreshold` / `ConfidenceConnected` / `IsolatedConnected` / `FastMarching` / `MorphologicalWatershedFromMarkers`、`ImageRegistrationMethod`（`VersorRigid3DTransform` / `AffineTransform` + `MattesMutualInformation`）。
2. **实测缺失或受限**：
   - `sitk.MorphologicalContourInterpolator` = **`False`**（非标准 PyPI SimpleITK 轮子成员）→ `interpolate` 改用 **质心对齐的 2D 有符号距离场插值（Raya-Udupa SDF）**，零新增依赖即可高质量插值稀疏关键层。
   - `sitk.BinaryThinning` **仅支持 2D**（实测 3D `5×5×11` 圆柱在 5 个 Z 层各自独立细化，非 3D 骨架）且 `VTK 9.7.2` **不含 VMTK** → 端到端血管中心线采用 `SignedMaurerDistanceMap` 脊线 Dijkstra（零依赖），完整拓扑树留给外部算法网关。
   - Windows 上 `vtkOSOpenGLRenderWindow` 缺失 `osmesa.dll`、`vtkEGLRenderWindow` = `False` → 不在 CI 强依赖原生 VTK 离屏 OpenGL；若未来需要无头 3D 渲染，采用确定性 CPU Z-buffer 三角形光栅化（原生输出精确深度与拾取射线，天然满足 D09 约束）。

---

## 4. 面向未来 WSI 病理与 Zarr v3 存储的契约预留缝隙

1. **已具备的良好缝隙（保持不动）**：
   - `SpatialReferenceSchema`（`packages/contracts/src/spatial.ts:206-243`）已为 `patient` / `slide` / `image-pixel` 多态联合；`artifacts.kind` 在 SQLite 为无枚举约束 `TEXT`；逻辑摘要（`logicalMaskSha256` 等）已独立于物理压缩/分块；`WorkspaceStore.readAssetRange`（`packages/core/src/store.ts:4441-4548`）已支持字节范围读取。
2. **Phase 1–3 期间必须守住的红线**：
   - **禁止**在 `comments` / `comment_grants`（`migrations.ts:272-298`）继续增加体影像专属的 `NOT NULL` 或收紧 `CHECK (anchor_kind IN ...)`，为未来 W2 增加 `slide-point/rect/polygon` 留出低成本迁移窗口。
   - **禁止**把 OpenSlide / OpenSeadragon 或 WSI 解码引入 `@medical-spatial/imaging`；保持 `scene` 为 `z.looseObject`，未来通过独立 `@medical-spatial/pathology-viewer` 按需加载。
   - **禁止**任何公开契约暴露 `assets/sha256/...` 物理路径或绕过 `WorkspaceStore.readAssetRange`；未来接入 Zarr v3 `sharding_indexed` 时，将 `zarr.json` 与每个不可变分片映射为标准 CAS 资产并经 `readAssetRange` 读分片尾索引与内块，即可零破坏兼容 GC、校验、备份与项目包导出，且保留权威 `RegularGrid`（规避 OME-NGFF 0.5 仅含缩放+平移、缺少旋转方向的问题）。
