# Medical Spatial v2 全阶段产品设计与技术实施方案

**版本** v2.0 Implementation Plan · 2026-12-23 · 代码基线 `2a0f58f`  
**调研依据** [v2 架构审计与参考项目一手调研报告](research/v2-architecture-audit.md) · [前期规划](next-phase.md) · [案例库设计](case-library.md) · [功能评估指南](feature-development.md)

---

## 0. 产品定位与五大核心设计原则

Medical Spatial 的长期目标是成为 **Agent-native 医学影像空间计算基础设施（医学影像领域的 Open Artifacts）**：让 AI Agent 与医学研究者能够在**同一个轻量、统一、可审计的平台**内优雅完成阅片、多尺度视觉取证、定量测距、专用 AI 分割、掩膜精修、三维分析与人工复核，而无需在 3D Slicer、OHIF、FSL、命令行脚本和独立 AI 仓库之间反复切换。

全部四个阶段的设计与开发严格遵守以下五项约束：

1. **Agent-first 后端协议（轻量发现 + 丰富可操纵工具 + 完备 Skills）**：所有核心医学能力（观察、测距、编辑、AI 推理、案例包、专科研究模块）一律经由 Core `OperationRegistry` 公开，采用两阶段渐进发现（~3 KB ID 列表 → 按需投影的模型可填 JSON Schema + 物理单位），让内置 Agent、外部 CLI/MCP Agent（Claude Code / Codex）与 Python 脚本共享完全一致的工具、幂等回执与 `ResearchRun` 审计流。
2. **UI SDK 视觉对齐（人类与 Agent 共享空间语境，绝不抢夺交互）**：前端接入 `@ui-sdk/react/agent` 的 `createAgent({ allow })` + `@ui-sdk/core` `bindPersistentLayer()`，并与 Core 的 `ViewCollaborationController` / `LiveViewSessionRegistry` 打通，实现“独立观察 → 单次定位/返回原视图 → 跟随与 0 ms 手动接管 → 原位分级确认”的顺滑协同，永不干扰医学画布指针事件或遮挡影像像素。
3. **Core 可嵌入 × Studio 可独立（双产品边界清晰）**：
   - **Core** 提供三层渐进嵌入（无界面 SDK/CLI → 纯原生 DOM/React 影像引擎 `@medical-spatial/imaging` → 完整 Studio iframe + `@medical-spatial/host`），可直接嵌入 **ClinMesh** 等宿主系统；
   - **Studio** 作为第一方独立工作台，只消费 Core 公开契约，不越权访问数据库。
4. **守住最新 Studio 的简洁空间优先 UI/UX**：面向人类的主界面必须坚持 `2a0f58f` 确立的简洁美学（单行 48px 顶栏、`<1680px` 互斥单侧栏、暗色中性影像画布零遮挡、渐进式披露、按需抽屉/弹窗），绝不因新增测距、案例库、专用 AI 或专科模块而退化为按钮堆砌的复杂驾驶舱。
5. **专用医学 AI 一等公民体验（Core 治理 + 人类把关 + Agent 可调）**：专用分割与分析模型（TotalSegmentator 多器官/病灶/血管/肝段、FSL BET/FLIRT、远程 HTTP/ONNX，以及未来 `nnInteractive` 点/框交互式 3D 分割）全部纳入 Core 授权、GPU 调度、多对象原子提交、来源可追溯与人工审核闭环；既提供流畅的临床 UI 体验，也允许 Agent 自主选模、跑推理、验结果、查漏检、局部精修并提审。

---

## 1. 总体架构蓝图与 Studio 简洁 UX 护栏

### 1.1 统一系统分层（消除当前双轨 Agent 与游离 AI 断层）

```mermaid
flowchart TD
  subgraph Human["面向人类的简洁入口（独立 Studio 或 外部宿主）"]
    ST["Studio Web 工作台<br/>研究目录(原型C) · 48px单行顶栏 · 互斥单侧栏<br/>LocalAiSegmentationSheet · 按需研究模块"]
    CM["ClinMesh / 外部宿主<br/>Tier 2 原生 Imaging 或 Tier 3 @medical-spatial/host iframe"]
  end

  subgraph AgentLayer["统一 Agent 协同层（内置与外部共享同一套协议）"]
    UISDK["@ui-sdk/react/agent (createAgent + bindPersistentLayer)<br/>+ ViewCollaborationController (独立/定位/跟随/0ms接管)"]
    SDK_AG["统一 AgentSessionRuntime (@medical-spatial/agent-sdk)<br/>+ ServerProxyModelDriver (/v1/agent/chat/stream + Egress校验)<br/>+ 两阶段渐进工具发现 (~3 KB -> 投影 Schema + 单位)"]
    EXT["外部 Agent (Claude / Codex / MCP / 脚本)<br/>medical CLI + skills/medical-spatial/ + medical mcp serve"]
  end

  subgraph Core["Medical Spatial Core (唯一权威写入源)"]
    REG["OperationRegistry (Hono 5 HTTP / SSE / Idempotency / D03 RBAC)<br/>obs · comment · distance · draft · review · run · case-pkg · ai · module"]
    DB[("SQLite v10->v12 + CAS资产存储<br/>project_case_origins · workspace_resume_records · ai_model_configs")]
    SP["受管 Python Spatial Worker (NumPy / SimpleITK / VTK)<br/>交互池(零重库) + 后台池(计算/重建/P1算子)"]
    AIP["专用 AI Provider Adapters (受 GPU 并发锁调度)<br/>uv TotalSegmentator · 外部CLI(FSL) · HTTP/ONNX · 交互提示(nnInteractive)"]
  end

  ST --> UISDK
  ST --> SDK_AG
  ST --> REG
  CM --> REG
  UISDK --> REG
  SDK_AG --> REG
  EXT --> REG
  REG --> DB
  REG --> SP
  REG --> AIP
  AIP -->|"多对象 algorithm.submitResult (候选+来源+空预测诊断)"| REG
```

### 1.2 Studio 界面简洁性硬护栏（Phase 1–4 合并前必查红线）

为了保证后续四个阶段的新功能不破坏 `2a0f58f` 的简洁体验，所有 Studio UI PR 须满足以下硬指标：

| 维度 | 不可突破的简洁护栏 | 新功能具体落位规则 |
| --- | --- | --- |
| **顶部纵深预算** | 阅片态严格保持 **1 行 `h-12`（48px）顶栏 + 1 条 `≤32px` 画布内窄工具条**（总非画布纵深 `≤88px`），严禁出现第二行工具栏或常驻左侧序列缩略图栏。 | • **测距（Phase 3）**：在导航图标组旁仅加 1 个紧凑尺子按钮（热键 `R`，保留 `M` 为 MPR/精修切换），结果列表放检查器 Tab 2（`测量与 3D`）。<br>• **专科研究模块（Phase 4）**：顶栏增加 1 个紧凑 `研究模块` 切换胶囊（默认 `通用阅片`），启用后替换检查器内容并显示 `退出模块`，**零新增侧栏**。<br>• **MRI 多序列（Phase 4）**：在检查标题下拉或检查器 Tab 1 顶部切换，窗宽自动适配非 HU 鲁棒预设。 |
| **横向画布占比** | `<1680px` 屏幕严格保持**最多 1 个右侧栏**（`检查器 328px` 与 `AI 助手 320–680px` 互斥），左侧导航栏在阅片态收起为 `0px` 滑出抽屉；`1440×900` 下主影像画布宽度 `≥68%`。 | 检查器固定 `≤4` 个主标签（`图层 | 测量与 3D | 批注 | 草稿`），禁止新增“AI 标签页”或“开发者终端标签页”。 |
| **渐进式披露** | 无分割时隐藏编辑工具；仅选 `brush`/`erase` 时显示笔刷半径滑条；AI/uv 日志与模型下载仅在按需弹窗或折叠区展现；闲置外部遥测折叠在 `<details>` 内。 | 专用 AI 推理始终保留在按需打开的 `LocalAiSegmentationSheet`，后台运行时顶栏胶囊静默显示 `AI 分割 42% · 取消`；配置统一归口 `StudioSettingsView`。 |
| **画布零遮挡** | 冲突提示、修订过时提示、差异横幅、空预测诊断、重建失败重试条全部置于暗色 `#0f1115` 画布**外侧**；画布四角仅保留 `≤11px` 等宽方向/层号/LPS/窗宽读数。 | Agent 停止与返回原视图悬浮胶囊采用 `@ui-sdk/core` `bindPersistentLayer()`（`popover="manual"`），保证模态框打开时仍可一键停止，同时外层容器 `pointer-events: none` 不拦截画布事件。 |
| **左侧导航克制** | 顶层导航上限 **6 项**：合并原 `工作台` + `案例目录` 为唯一首页 `研究目录`，保留 `研究项目`、`影像库`、`审核队列`、`研究记录` 及底部 `设置`。 | 原 `CaseDirectoryView` 的 uv 脚本退居研究目录的「AI 脚本案例」筛选项，运行日志与源码预览迁入按需滑出抽屉。 |

---

## 2. 四阶段详细实施方案（连续可落地）

### 阶段 0（前置安全与隐私热修 · 1–2 天，随阶段一首批合入）

在进入新功能前，先关闭调研暴露的 4 项安全与隐私漏洞（零破坏性变更）：
1. **收口 `/v1/cases/models/segment` 权限漏洞**（`apps/server/src/app.ts:4844-4887`）：补齐 `isProjectAllowed(principal, targetWs, body.projectId)` 校验；将临时子进程令牌权限从 `Object.values(SERVICE_PERMISSIONS)` 收窄为 `[WORKSPACE_READ, WORKSPACE_WRITE, ARTIFACT_READ, ARTIFACT_WRITE, JOB_READ, JOB_WRITE]`，彻底剥离 `REVIEW_APPROVE` 与 `WORKSPACE_ADMIN`。
2. **消除路径泄露**（`apps/server/src/case-runner.ts:907`）：`GET /v1/cases/models` 剥离 `atlasDir`/`weightsDir` 本地绝对路径字段，仅返回公开只读配置与脱敏状态。
3. **补齐 `@medical-spatial/host` 依赖边界与只读后端强制**（`scripts/check-deps.mjs`、`scripts/studio-worker.mjs:148-165`）：为 `host` 添加依赖黑名单规则；`runtime.open({ readOnly: true })` 签发真正只读令牌，让 Core 独立返回 HTTP `403`。
4. **修复评论授权集漏掉测距操作**（`packages/core/src/comment-operations.ts:110-145`）：将 `spatial.inspectDistance` 加入 `ASK_ALLOWED_OPERATIONS`，将 `annotation.createPoint`、`spatial.distance`、`spatial.inspectDistance` 加入 `EDIT_ALLOWED_OPERATIONS`。

---

### 阶段一 · Agent 基础设施收口：可靠认领、渐进式工具/Skills 与 UI SDK 视觉对齐

**目标**：让内置 Agent 与外部 Agent（CLI / Codex / Claude / MCP）共享同一套轻量、高可靠、可恢复、可视化对齐的 Core 工具基础设施。

#### 1.1 任务 A1：投递认领与断线恢复（对齐 Open Artifacts Wake 账本）
- **核心改动**：
  - `apps/studio/src/lib/studio-pi-orchestrator.ts:1246-1347`：
    - 移除 `runs.list`、`inspectDelivery`、`claimDelivery` 的静默 `catch {}`。
    - 建立严格 `fail-closed` 认领前置门禁：
      1. `inspectDelivery` 识别 `replied` → 返回 `already_replied`（0 次 `runs.create`）；`cancelled`/已撤销 → 返回 `delivery_cancelled`（0 次）；`claimed` 且 `claimedBySessionId !== this.sessionId` → 返回 `claimed_by_other_session`（0 次）；`pending` 且 `targetSessionId !== this.sessionId` → 返回 `reassigned_to_other_session`（0 次）；`503`/网络错误 → 抛出可重试 `DELIVERY_CLAIM_UNAVAILABLE`（0 次）。
      2. 认领幂等键改为包含会话 ID：`pi-claim-${deliveryId}-${this.sessionId}`（根除同 `actorId` 双会话竞争触发 `409 IDEMPOTENCY_CONFLICT` 的隐患）；仅在返回 `deliveryStatus === "claimed" && claimedBySessionId === this.sessionId` 时放行 `runs.create`。
      3. 重连恢复查询 `listDeliveries({ targetSessionId, deliveryStatus: "pending" })` 与 `listDeliveries({ claimedBySessionId, deliveryStatus: "claimed" })`。
  - `packages/core/src/run-operations.ts:635-720`：纵深防御，Core 侧在 `runs.create` 拒绝绑定到已 `cancelled` 或 `replied` 投递的请求（`409 REVISION_CONFLICT`）。
- **验收标准**：补充 8 组回归测试（4 种单会话故障 + 取消态 + 双会话改派/断线/并发重复唤醒 + 并发无归属抢占 + 认领后改派防覆写），全部异常场景 `runsCreateCalls === 0`，有效投递严格执行 1 次。

#### 1.2 任务 A2：两阶段轻量工具发现、统一 Agent 运行时与 Skills 升级
- **两阶段渐进式工具发现（1.14 MB → ~3–6 KB）**：
  - 扩展 `packages/agent-sdk/src/ports.ts:127-144` 与 `session-runtime.ts:758-765`：`ToolDescriptor` / `HostToolDefinition` 新增可选字段 `parameters`（JSON Schema）、`hostBoundFields`（宿主锁定字段清单）、`units`（明确物理/索引单位，如 `"0-based voxel index"`、`"HU"`、`"mm (patient LPS)"`）、`coreOperationId`、`actionKind`（完全向后兼容旧宿主）。
  - 在 `packages/contracts/src/operations.ts` 提供 `projectOperationDescriptorToTool()`，直接从 Core Zod/JSON Schema 派生模型可填参数（剥离 `outputJsonSchema` 与宿主锁定字段 `volume`/`runId`/`commentId`/`deliveryId`/`commentGrantId`/`sessionId`/`idempotencyKey`），确保零 Schema 漂移。
  - 首期落地 `image.slice`（24,934 B → ~480 B）与 `comment.reply`（按意图裁剪：`readonly_replay` 完全隐藏，`ask` 剥离 `candidate`/`reviewId`，`edit` 允许候选提审，~620–820 B），并按任务工作流分组（`observe` / `comment` / `measure` / `draft_edit` / `review_run` / `case_ai` / `live_ui`）控制单轮工具定义总量 `≤6 KB`。
  - 在 `apps/server/src/app.ts` 支持 `GET /v1/operations?authorized=true&view=summary`（仅元数据不含大 Schema，~4 KB）与按需单条查询缓存；在 `StudioPiToolRegistryMetrics` 记录 `discoveryPayloadBytes`、`toolPromptBytes`、`discoveryRoundTrips`、`invalidArgRetries` 与成功率对照。
- **统一双轨 Studio Agent 运行时**：
  - 扩展 `ModelInferenceDriverPort` 支持可选 `streamTurn()`；新增 `apps/studio/src/lib/server-proxy-model-driver.ts`，将 `AgentSessionRuntime` 接到现有生产级 `/v1/agent/chat/stream`，在发送任何 CT PNG 附件前强制执行 `evaluateEgressPolicy()`（校验云端外发与像素授权）。
  - 将 `StudioClinMeshAgentSidebar.tsx` 迁移至统一 `AgentSessionRuntime`（持久化会话、Core 回执预检、Epoch 刷新与 `ResearchRun` 绑定），将原侧栏硬编码核心工具迁入 `ui-bridge/tool-registry.ts`，将空间评论“询问/修改”统一走 Core `comment.send → deliveryId → comment.reply`，逐步收敛冗余的 `StudioAssistantHostPanel`。
- **CLI 与 Skills 全面增强**：
  - `packages/cli`：拆分 10,343 行单文件为分域命令模块；为 `medical operations list` 增加 `--ids-only` / `--summary`，为 `describe` 增加 `--input-only`；新增 `medical comment wait-delivery`（SSE/轮询阻塞等待投递）与轻量 MCP 桥 `medical mcp serve`（复用同一 Core 渐进工具协议，让 Claude Code / Codex / 任意 MCP 客户端即插即用）。
  - `skills/medical-spatial/`：立即修正 `SKILL.md:25`（用 `medical workspace inspect --json` 取代 1.14 MB 的全量目录打印）；补齐现有未文档化命令（`exec`、`scene`、`spatial split-by-plane`、`algorithm`、`nifti`、`export`、`project`），并随阶段二～四逐步新增模块化参考指南：`references/measurement.md`、`references/ai-models.md`、`references/liver-planning.md`、`references/mri-external-algorithms.md`。

#### 1.3 任务 A3：UI SDK 视觉对齐（`createAgent` + `ViewCollaborationController`）
- 新增 `apps/studio/src/ui-bridge/ui-sdk-agent.ts`：引入 `@ui-sdk/react/agent` 的 `createAgent({ allow })`，取代 `studio-agent-orchestration.ts` 的原始 DOM 文本抓取点击；订阅 `agent.subscribe(change => change.source !== "agent")` 将人类 UI 操作增量精简回传下一轮上下文。
- 将 `StudyWorkspaceView.tsx:3425-3540` 中 Agent 视口导航与 `vision_inspect_slice` 全部收归 `ViewCollaborationController` + `LiveViewSessionRegistry`，并修正 `isUserDrawing` 绑定至真实指针落笔态 `collabState.isActivelyDrawing`（而非选画笔即锁死）。
- 为敏感操作标记 `data-agent-confirm`，为人工专属医学裁决与危险操作（`review.approve`/`reject`、`exec.decideAuthorization`、工作空间恢复）同时施加前端 `data-agent-hidden` + 后端 Core RBAC 双重保护。
- 在 `StudioAgentPresenceOverlay.tsx` 引入 `@ui-sdk/core` `bindPersistentLayer()`，确保顶部弹窗打开时「停止」与「返回原视图 / 已手动接管」胶囊依然可点，且画布上的任何滚轮/拖窗/绘制动作均以 **0 ms 同步解绑跟随**。

---

### 阶段二 · 研究目录、版本化案例包、跨端口续看与 Core 治理的专用 AI 平台

**目标**：交付人类研究者与 Agent 共享的“开箱即用真实病例工作流 + 一等公民专用 AI 模型体验”，确保重启/换端口无缝恢复且界面始终保持极简。

#### 2.1 任务 B1 & B2：统一原型 C「研究目录」与 TCIA `CRLM-CT-1005` 案例包
- **统一研究目录（合并 `workbench` + `cases`）**：
  - `scripts/start-studio.mjs:89-93` 去除强制 `?view=cases`；`App.tsx` 普通启动始终进入统一「研究目录」首页（仅授权深链接和 iframe `open` 直达指定检查），空工作空间启动后项目数严格为 **0**。
  - 采用原型 C 两栏布局：左侧统一搜索与筛选（`全部 | 我的项目 | 案例包 | AI 脚本`），分组展示“继续研究 / 我的研究项目”、“版本化标准案例包（`CRLM-CT-1005` + `synthetic-liver-phantom`）”与“AI 脚本案例”；右侧粘性详情栏展示预览、来源/许可、校验进度与单一主按钮（`继续研究` / `选择案例`）。原 AI 脚本的日志与源码移入按需滑出抽屉，AI 模型设置统一跳往 `StudioSettingsView`。
  - 再次选择已实例化过的案例时，弹出简洁对话框列出当前授权且 `caseOrigin.caseId` 匹配的项目（支持改名追踪），提供各自「继续」与「从原始案例创建新研究」。
- **版本化案例包生命周期（`packages/contracts/src/case-packages.ts` + `apps/server/src/case-package-manager.ts`）**：
  - 新增受控路由 `/v1/case-packages`（列表、详情、预览图、`prepare`、`pause`、`retry`、`verify`、`instantiate`），与既有 `/v1/cases/*` 和平共存。
  - 缓存目录实行严格原子流转：`staging/<caseId>/<version>-<attempt>/` → 按序列（`ct` 141 张 74,300,964 B → `ct.verified.json`；`seg` 1 份 12,811,090 B → `seg.verified.json`）流式下载、支持 `AbortController` 暂停与已验序列续传 → 全量 `verifyDefaultCasePack`（87,112,054 B + `aggregateInventorySha256` + `LICENSE-NOTICE.md` + `initial-display-scene.json`）→ 原子改名至 `published/`；损坏目录移入 `quarantine/` 且保留旧的 `lastKnownGoodVersion`。
  - 离线发行包内置已校验 `bundledCasePacksDir`（断网即就绪）；源码环境后台静默准备且首页立即可操作；断网/失败时提供重试及明确标识的离线 `synthetic-liver-phantom`。

#### 2.2 任务 B3 & B4：独立项目、跨端口续看与 5 对象 2D/3D 首屏预设
- **Core SQLite 迁移 v11（`packages/core/src/migrations.ts`）**：
  - 新增 `project_case_origins` 表：记录 `case_id`、`case_version`、`manifest_sha256`、`creation_request_key`（工作空间级唯一约束，双击/重试幂等只建一次）、`setup_status` 与分步幂等键（`${reqKey}:import-ct` / `:import-seg` / `:init-scene`）、已完成资源引用及 `segment_number_map_json`。CT 成功而 SEG 失败时，目录显示「继续准备」，点击后复用同一 `projectId` 跳过已提交的 CT 继续导入。
  - 新增 `workspace_resume_records` 表：按 `(workspace_id, actor_id, project_id, volume_artifact_id)` 持久保存最近访问的固定 `segmentationRef`、`draftId`、`active_module_id`、完整 `SceneViewportState`、`linked_mesh_refs` 与 `linked_measurement_refs`。通过 `GET /v1/workspaces/:wsId/resume-records`（严格按当前 `allowedProjects` 过滤）与防抖 `PUT .../resume-record` 取代端口敏感的 `localStorage` 作为跨端口续看权威。
  - **跨修订续看策略**：若离开时位于 `@2` 而外部已生成 `@3`，点击「继续研究」优先恢复 `@2`（保持历史测量口径一致），并在画布外侧显示温和横幅提供 **[查看差异]**、**[切换到 @3]**（旧测量/表面标为 `历史版本`）、**[继续使用 @2]**。
- **5 对象 2D/3D 首屏预设（向后兼容扩展）**：
  - `packages/contracts/src/scene.ts` 为 `SceneSegmentAppearanceSchema` 增量添加可选字段 `color?: #RRGGBB`、`visible3D?: boolean`、`opacity3D?: number`（旧场景省略时自动继承 2D 值）。
  - 升级 `CRLM-CT-1005` 清单至 `1.1.0`（兼容 `1.0.0`），首屏立即渲染真实 CT 轴位（肝窗 W150/L30，零基 `(124,167,87)` 即第 88 层、77 HU、选中 `#5 Tumor_1`），修复 `Surface3DPanel.tsx:182-186` 移除强行覆盖选中对象不透明度的 bug，后台以并发=1 顺序重建 3D 表面（`Liver #1` 半透明 0.34 → `Tumor_1 #5` 显示 → `Hepatic #3` 显示 → `Portal #4` 显示 → `Liver Remnant #2` **2D 开 / 3D 默认隐藏**），单项失败行内重试且不覆盖用户后续相机操作。

#### 2.3 任务 B5：专用医学 AI 平台升级（Core 治理 + 人类极简体验 + Agent 可调）
把 `2a0f58f` 的内置 `uv` AI 推理从 `examples/liver-ai-workbench` + 内存 `Map` 全面升级为 **Core 治理、Provider 解耦、人类与 Agent 共享的一等公民能力**：

1. **多对象原子提交与 Core 操作注册**：
   - 扩展 `packages/contracts/src/algorithm-gateway.ts` 与 `packages/core/src/algorithm-operations.ts`：`algorithm.submitResult` 支持 `"derived-segmentation-set"`（`1..64` 对象原子提交），完整保留 `empty: true, voxelCount: 0` 的合法空预测对象、两两重叠统计与分离的 `callerDeclared` vs `coreMeasured` 来源审计（模型 ID/版本、权重 SHA-256、设备、耗时、`predictionStatus: "ok" | "partial-empty" | "empty"`）。
   - Core SQLite **迁移 v12** 新增 `ai_model_configs` 表（取代 `.scratch/liver-ai-bundles/workbench-config.json`）。
   - 在 `OperationRegistry` 注册 4 个公开操作（经 TS/Python SDK、`medical ai ...` CLI、Pi/Studio Agent 与 Skills 统一调用）：
     - `ai.listModels`：返回脱敏模型清单、实时 GPU 与可用显存、复合任务全量数据集权重校验状态（如 `liver_fast` 校验 `297+008`，`liver_segments` 校验 `297+008+570`；**补齐 `Dataset591` `liver_lesions`**）及许可证声明。
     - `ai.configureModels`：多医院自定义名称、默认模型、启用状态与 GPU 并发上限。
     - `ai.prepareWeights`：持久化 Core Job + 单包下载锁 + SHA-256 完整性校验 + 可取消。
     - `ai.runSegmentation`：持久化 Core Job + 幂等键 + **1 槽 GPU 并发互斥锁**（与 2D 交互池隔离）+ 进程树彻底取消（Windows `taskkill /T /F` / POSIX 进程组）+ CUDA OOM 捕获返回结构化 `LIMIT_EXCEEDED` 及可选 CPU 回退 + 支持 `derived-segmentation` 或 `local-mask-draft` + 可选 `autoReconstruct3d` 与 `runId` 绑定 + **合法处理 0 体素空预测（修复 `case0007` 崩溃）**。
2. **解耦 Provider Adapter 架构（`apps/server/src/ai-providers/`）**：
   - 定义统一端口 `AiModelProviderAdapter`，将模型执行脚本从 `examples/` 迁入受管 `engine/ai-adapters/`：
     - `UvPythonAiProviderAdapter`（TotalSegmentator：`008` 肝血管/肿瘤、`591` 肝病灶、`297` 全肝/快速多器官、`570` Couinaud 8 肝段、`913` 肺结节）；
     - `HttpInferenceAiProviderAdapter`（远程 GPU / Triton / ONNX 推理服务，走加密凭据与域名白名单）；
     - `ExternalCliAiProviderAdapter`（为 Phase 4 FSL `BET`/`FLIRT` 预留，强制隔离非商业许可）；
     - `InteractivePromptAiProviderAdapter`（为后续 `nnInteractive` 点/框/涂鸦 3D 交互式分割预留，直接接受正/负 LPS `AiPromptItem[]` 写入受限 ROI 草稿，让 Agent 1–2 次点击即可生成高质量 3D 掩膜）。
3. **Studio 人类一等公民 AI 体验（保持极简）**：
   - `LocalAiSegmentationSheet` 与 `AgentLiveJobCard` 统一基于 Core SSE `/v1/events` 的 5 阶段进度模型（移除 850ms 轮询，刷新可续接）；模型推荐升级为基于 `modality`/`intensityUnit`/Z 轴覆盖/已有标签的结构化推荐，并显示实时可用显存、预估耗时与许可标签。
   - **空预测温和诊断**：`predictionStatus === "empty"` 时显示画布外温和琥珀条（如 `AI 008 未检出病灶 · 已记录来源`）+ 快捷芯片 `[尝试 591 病灶模型]` `[叠加对比]` `[新建草稿]`。
   - **多模型轻量对比（解决单分割限制）**：将 `MedicalMprViewport` 的 `reviewDiffOverlay` 泛化为 `ComparisonOverlaySpec`——在图层选择器旁提供紧凑 `+ 叠加对比` 气泡（最多固定 2 份参考/AI 分割以实线/虚线/点线叠加，如 `SEG Ref` vs `AI 008` vs `AI 591`，按 `Space` 快速窥视），并复用现有同步并排视图展示 Union Dice / 体积差 / 漏检连通域数；3D 面板支持按来源同时叠加多份表面。
   - **一键进入治理流**：AI 候选卡片提供明确的双按钮——`采用到草稿精修`（`draft.create` / `review.adoptToDraft`）与 `提交人工审核`（`review.validateCandidate` + `submitAsIs`/`submitReview`），Agent 永远无法自审批准。

---

### 阶段三 · 跨入口测距、轻量阅片引擎、Core 嵌入收口与外部包验收

**目标**：打通跨 5 个入口的精确物理测距，消除影像引擎 2× 内存重复并完成帧缓存与 Cornerstone Tools 实证实验，交付可脱离 Monorepo 独立安装的 Core + Host SDK + Web 发行包，并跑通全套性能基准。

#### 3.1 任务 C1：跨入口测距与 `@cornerstonejs/tools@5.29.5` 实证
- **Studio Canvas 2D 交互测距**：
  - 在 `studio-mpr-geometry.ts` 增加 `"measure-distance"` 工具（热键 `R`），支持**同层及跨切面/跨平面 3D 斜距拾取**（点击点 A → 悬停在 `canvasRef` 绘制虚线琥珀预览，绝不污染 `offscreenRef` → 点击点 B 生成稳定幂等键，串行调用 Core `annotation.createPoint` ×2 + `spatial.distance`，回执返回后自动升级为实线翠绿正式标注并写入 `GeometryWorkbenchPanel`）。
  - 零新增体数据拷贝；只读模式支持本地预览但禁用落库。
- **原生 Viewer 接入 `@cornerstonejs/tools@5.29.5`（实验验证并定型）**：
  - 在 `packages/imaging` 锁定 `@cornerstonejs/tools@5.29.5`（精确匹配 Core `5.29.5`），保留 Vite 8 `events` shim 并实测 `lodash.get` 互操作与打包体积增量。
  - 引入 `activeInteractionMode: "crosshair" | "length"`，测距时屏蔽 `hostEl` 左键 `pointerdown` 十字线跳转（规避与 `LengthTool` `mousedown` + 400ms 双击容差的冲突）。
  - 严格实行预览与正式分离：`LengthTool` 负责交互拖拽，监听 `ANNOTATION_COMPLETED` 取 LPS 端点调用 Core `annotation.createPoint` + `spatial.distance`，通过 `getTextLines` 区分 `Preview` 与 `Core [meas@rev]`；通过 `LengthTool.hydrate()` 反投影来自 CLI/SDK/Agent/Studio 的既有测量。
  - 严格按 5 步顺序销毁（`cancel` → `removeAnnotation` → 移除监听 → `removeViewports` → `destroyToolGroup` → `renderingEngine.destroy`），保证多实例安全且释放后 `activeListenerCount === 0`、孤立标注数为 `0`。
- **5 mm 标志点六维跨入口验收**：复用 Slicer T2（`5.000000 mm`）及 `CRLM-CT-1005` 真实 5 mm 标志点对，验证 CLI / TS SDK / Python SDK / Agent / Studio / 原生 Viewer 端点、单位、参考系、修订、摘要一致（`≤1e-6 mm`），验证调窗/缩放不变性、跨参考系 `422 SPATIAL_MISMATCH` 拒绝、2D-only `MISSING_3D_GEOMETRY` 阻断与重启回放（且交互池零加载 VTK/SimpleITK）。

#### 3.2 任务 C2：消除 2× 内存重复与轻量阅片有界帧缓存实验
- **无条件立即修复**：修复 `packages/imaging/src/viewer-controller.ts:2418` 在 MPR 填充期间仍向 `SliceFetchScheduler` 重复缓存切片的 bug——提升到共享卷后立即清空 `scheduler` 冗余切片拷贝，**直接将 385 层 int16 CT 的 MPR 稳态 CPU 内存从 385 MiB 砍半至 192.5 MiB（-50%）**，并复用 `stageImgData` 消除逐帧 RGBA 临时分配。
- **有界帧缓存 A/B 实验（`volumeBackingMode: "eager-shared" | "bounded-lazy-mpr"`）**：
  - 在 `axial-only`、`2d-only` 与 ClinMesh 模式下，Stage 1 **不分配** `sharedVolumeData`，仅以有界 LRU 帧缓存（对比 16 MiB / 32 MiB，钉住当前层）供图（首帧从 192.5 MiB 降至 **0.5 MiB**，全卷轴位滚动封顶 **≤32 MiB**，0 GPU 纹理）；仅在显式进入 3-plane MPR 时升级分配单份共享卷并复用已缓存层。
  - 在 512×512×385 int16 与 `CRLM-CT-1005` 上实测分配量、物理 RSS、JS Heap、GPU 显存、首帧耗时、命中/未命中滚动帧时间、升格 MPR 耗时及 20 轮切换漂移（`≤10%`），按实测数据决定是否默认启用。

#### 3.3 任务 C3：三层嵌入收口、`packages/host` 独立发布与双案例性能验收
- **`packages/host` 脱离 Monorepo 并纳入正式发布列车**：
  - 重构 `packages/host/src/runtime.ts` 支持传入已安装的 `serverEntry`、`webDir`、`workerCommand`（清除 `scripts/studio-worker.mjs` 相对路径与 `clinmesh-research` 硬编码/静默造数据）；补全 `viewer.ts` 的 `operate`/`open`/`focusComment`/`closeCheck` 与结构化错误透传；为 `acquire()` 增加租约心跳 TTL 防崩溃泄漏；修复 `react.ts` 的 `files` 依赖避免重渲染重建 iframe。
  - 将 `@medical-spatial/host-*.tgz` 纳入 `pnpm release:web:build` 与 `SHA256SUMS.txt` / SBOM。
- **仓外隔离安装与双案例验收**：
  - 在系统临时目录中分 4 个隔离目录安装同批 Core + Web tarball/wheel（校验零 `workspace:*`、零禁止依赖），依次验收：无界面 Core + Python SDK、原生 DOM 宿主（挂载/5 mm 测距/切换/卸载）、Studio 静态包 + `@medical-spatial/host` iframe（含只读 Core `403`）。
  - 扩展 `scripts/verify-ms42-headless-agent.mjs` 跑通**合成体模 + 真实 `CRLM-CT-1005`** 双案例的「仓外无界面 Agent 认领/观察/测距/提审 → Core 重启 → Studio 审核修改裁决 → Core 二次重启 → 只读回放零新增写入与模型调用」。
  - 执行冷/暖缓存各 ≥20 次基准测试，验证首幅轴位冷缓存 `p95 ≤ 3 s`、连续交互 `p95 ≤ 33 ms`、20 轮切换内存中位数增幅 `≤ 10%`，并单列服务启动、下载、导入、MPR 就绪、3D 就绪及无界面 Core 冷启动/空闲内存/观察字节报告。

---

### 阶段四 · 专科研究模块、ClinMesh 接入、高 ROI P1 算子、MRI 与远期模态预留

**目标**：在不污染 Core 与 Studio 简洁性的前提下，按高 ROI 顺序扩展专科工作流、外部临床宿主、高效 Agent 3D 算子与 MRI 模态，并为未来 WSI 病理与 Zarr v3 守好演进边界。

#### 4.1 任务 D1：按需专科研究模块 SDK 与肝脏 A/B 工作流（ADR 0008）
- 新建纯无头包 `packages/study-modules/`（`@medical-spatial/study-modules`，仅依赖 `contracts`/`spatial`/`sdk`，零 React/Node/Cornerstone，同步加进 `scripts/check-deps.mjs`），定义 `StudyModuleManifest`、`StudyModuleRoleDefinition`、`StudyModuleRunRecord`（以 `derived-measurement` 持久化入 Core，可离线随项目包迁移）与 `checkStaleness()`。
- 交付首个标杆模块 **`liver.remnant-ab`**：
  - 组合 Core 已验证算子 `segmentation.intersect`（方案 A：全肝 ∩ 参考保留区，亦可选 Couinaud 肝段组合）+ `spatial.splitByPlane`（方案 B：LPS 平面切割及守恒报告）+ `spatial.volume` + 病灶先并集防重叠重复计数，严格计算 `B − A` 有符号体积差（mL）与占比差，互换 A/B 符号严格反号；
  - 同步提供 `medical module run liver.remnant-ab --json` 与 Studio 按需懒加载抽屉面板（角色绑定 + 平面预览 + A/B 对比卡 + 旧修订过时横幅“保留旧结果 / 基于新版重算”），两者输出逐位一致。

#### 4.2 任务 D2：ClinMesh 受控胸部 CT 只读嵌入验证
- 采用 **Tier 2（`@medical-spatial/imaging` `ViewerController` + 轻量 ClinMesh 适配器）**，保留 ClinMesh 既有的就诊授权、已阅确认与 Pi 临床助手边界：
  - 只读权限集（前端禁编辑 + Core 独立 HTTP `403`）与默认肺窗预设（W1500/L-600）；
  - 当 ClinMesh `frame-stack` 缺少完整 `RegularGrid` 时自动降级为 `2d-only`（显示 `2D-T/B/L/R`，阻止 MPR 与 3D 定量，返回 `MISSING_3D_GEOMETRY`）；
  - 严格首帧门控（真实校准像素绘出后仅触发一次 `onFrameShown`）；
  - Epoch/检查切换时立刻触发 `AbortSignal`、释放旧卷与缓存，迟到响应写入 `isolatedLateEvents` 绝不污染新视口。

#### 4.3 任务 D3：高 ROI P1 空间算子（零新增 Python 依赖，大幅放大 Agent 3D 编辑力）
基于锁定 `SimpleITK 2.5.8` + `VTK 9.7.2` + `NumPy 2.5.5` 实证能力，优先落地能让 Agent 用 **1–2 次工具调用代替 30 次逐层画笔** 的高杠杆算子：
1. **`morphology.*`（`dilate`/`erode`/`open`/`close`/`fillHoles`）**：基于 `SignedMaurerDistanceMap(useImageSpacing=True)` 实现精确物理毫米级边缘调整，解决各向异性 CT 盒式核失真，严格受限于 `roiIjk`。
2. **`segmentation.filterIslands`**：扩展现有 `segmentation.components` 支持保留最大连通域/按 mm³ 阈值清除碎斑并写回草稿（2 天见效，极大提升 AI/区域生长后处理质量）。
3. **`interpolate`（稀疏关键层插值）**：针对 SimpleITK 2.5.8 缺失 `MorphologicalContourInterpolator`，采用**质心对齐 2D 有符号距离场（SDF）插值**，严格保护已画关键层不被改写，将多切片标注工具调用与视觉 Token 降低 5–8×。
4. **`regionGrow`（有界区域生长）**：基于 `ConnectedThreshold`/`ConfidenceConnected` + 物理最大半径与 `maxGrowthVoxels` 泄漏保护熔断（防误灌全腹腔），配合 `image.sample` 让 Agent 放 1–3 个 LPS 种子即可生成 3D 候选。
5. **`spatial.register`（刚性/仿射配准）与 `registration` 不可变资产**：基于 `sitk.ImageRegistrationMethod` + `MattesMutualInformation`，支撑多期相 CT 与 MRI 阶段 3；同步开放 DICOM SEG `LABELMAP` 与显式阈值 `FRACTIONAL` 导入，及研究级 `vascular.territory`（掩膜内 `DanielssonDistanceMap` Voronoi）与端点脊线中心线。

#### 4.4 任务 D4：MRI 四阶段接入（对齐 `fslpy` + `niivue`）与远期模态演进
- **Stage 1（3D T1 结构像与非 HU 泛化）**：扩展 `nifti_io.py` 解析 `cal_min`/`cal_max`、计算 NiiVue 式中心 50% 鲁棒 2%–98% 分位窗宽及斜/剪切角检测；泛化 `packages/imaging` 与 `observation.py` 移除硬编码 `Modality="CT"` 与 `"HU"`（改用 `calibratedValue` + `intensityUnit`）；补充 `export.volumeNifti` 与 Python SDK 流式 `download_nifti()`。
- **Stage 2（可选外部 FSL `BET` 脑提取）**：零 Core/Worker 依赖、严守 FSL 非商业许可隔离，提供经 `ExternalCliAiProviderAdapter` 或独立 Python SDK 脚本（兼容 Linux/macOS/Windows WSL2）的外部调用链路，输出经全卷格网校验后进入 Core 未认可候选与人审。
- **Stage 3（T1↔T2 FSL `FLIRT` 配准）**：内置纯 NumPy FLIRT→LPS 精确转换（严格按每幅影像 $\det(M_{3\times 3}) > 0$ 处理 radiological/neurological X 轴翻转，杜绝左右脑镜像），产出不可变 `registration` 资产并复用 `spatial.transformPoint`/`spatial.resample`，以混合手性样本验收 `≤1e-3 mm` 标志点误差与 `≤1e-6 mm` 逆变换误差。
- **Stage 4 与更远期（WSI / Zarr v3 / 交互式 AI）**：
  - 4D fMRI（时间轴 TR）与 DWI（`bvals`/`bvecs` 随旋转同步更新）按独立契约演进；
  - 交互式 3D 分割（`nnInteractive`）直接接入阶段二预留的 `InteractivePromptAiProviderAdapter`；
  - 数字病理 WSI 按 [pathology.md](research/pathology.md) 的 `W1 → W2 → W3` 路线经独立懒加载阅读器接入；Zarr v3 `sharding_indexed` 按 CAS 分片资产 + `readAssetRange` 接入；原生 VTK 离屏渲染因 Windows 缺 OSMesa 延后，按需以确定性 CPU Z-buffer 光栅化替代。

---

## 3. 数据库迁移、契约增量与依赖顺序总览

### 3.1 SQLite 渐进迁移路线（完全向前兼容，零破坏旧工作空间）

| Schema 版本 | 归属阶段 | 新增表 / 变更 | 升级回退与兼容验证 |
| --- | --- | --- | --- |
| **v10**（现有） | v1.0 | 全部现有表 | 保留 `v1/v7/v9 -> v10` 升级测试 |
| **v11** | 阶段二（B3） | `project_case_origins`（案例来源、幂等键、分步导入断点）+ `workspace_resume_records`（跨端口续看记录） | 旧项目 `caseOrigin: null` 正常归入「我的项目」；续看记录不进入便携项目包导出 |
| **v12** | 阶段二（B5） | `ai_model_configs`（模型显示名、默认模型、启用态、GPU 并发策略，取代 `.scratch` JSON） | 旧工作空间无缝采用内置默认清单；公开 API 零本地路径字段 |
| *(无迁移)* | 阶段四（D3/D4） | `ArtifactKindSchema` 增量添加 `"registration"`（未来 `"slide"`） | SQLite `artifacts.kind` 为无枚举 `TEXT`，零建表成本 |

### 3.2 推荐执行波次与关键依赖图

```text
Wave 0 (1–2d · 安全热修)
  └─ [S0] 收口 /v1/cases/models/segment 越权与路径泄露 + host 边界/只读 403 + 评论测距权限

Wave 1 (并行开工 · 阶段一 + 阶段二前半)
  ├─ [A1] Agent 投递认领与断线恢复 (8 组回归) ──────────────► [A2] 两阶段轻量工具发现 + 双轨运行时统一 + CLI/Skills/MCP
  ├─ [A3] @ui-sdk createAgent + bindPersistentLayer + 视口协同统一
  ├─ [B1] 原型 C 统一「研究目录」首页 ───────────────────────┐
  └─ [B2] TCIA CRLM-CT-1005 案例包流式下载/序列断点/离线包 ──┴─► [B3] 独立项目/v11 迁移/跨端口续看 ──► [B4] 5 对象 2D/3D 预设

Wave 2 (承接闭环 · 专用 AI 升级 + 阶段三核心)
  ├─ [B5] Multi-seg algorithm.submitResult + v12 + Core ai.* Ops + GPU 锁 + 多模型对比 UI + 空预测诊断
  ├─ [C1] Studio 2点测距(R) + @cornerstonejs/tools@5.29.5 原生实验 + 5mm 跨入口联验 (依赖 A2, B3)
  └─ [C2] 立即修 2× SliceFetchScheduler 重复(-50% CPU) + 有界帧缓存 A/B 实验

Wave 3 (收口交付 · 阶段三发布验收)
  └─ [C3] packages/host 脱钩 Monorepo 入发布包 + 4 目录仓外隔离安装 + 合成&真实双案例 Agent/审核 + 20 轮冷暖性能基准 (依赖 A2, B4, C1, C2)

Wave 4 (业务与能力扩展 · 阶段四连续推进)
  ├─ [D1] @medical-spatial/study-modules + 肝脏 A/B 保留区模块 (CLI & Studio 一致)
  ├─ [D2] ClinMesh 受控胸部 CT 只读嵌入验证 (Tier 2 + 2d-only 降级 + Epoch 隔离)
  ├─ [D3] 高 ROI P1 算子: morphology.* -> filterIslands -> interpolate -> regionGrow -> register / LABELMAP SEG
  └─ [D4] MRI 四阶段 (3D T1 非HU -> 外部 FSL BET -> FLIRT->LPS -> 4D/DWI) + nnInteractive 适配器 / WSI / Zarr v3
```

---

## 4. 关键验收门槛与风险回退表

| 验收维度 | 硬性通过门槛 | 风险与回退机制 |
| --- | --- | --- |
| **安全与合规** | `pnpm check:deps` 0 违规；AI/宿主子进程只持最小权限（无 `REVIEW_APPROVE`）；只读嵌入直调写 API 必得 Core `403`；公开 API/日志/证据 0 本地路径泄露；FSL 非商业工具零打包进 Core。 | 新接入路由均通过自动化越权与路径扫描测试拦截合入。 |
| **Agent 协议与技能** | 4 种认领异常 `runs.create === 0`；双会话改派/重复唤醒严格执行 1 次；工具发现字节由 1.14 MB 降至 `≤6 KB`；回放零新增模型调用/任务/医学写入。 | `ToolDescriptor` 新增字段全部可选，旧宿主无缝兼容。 |
| **Studio 简洁 UX** | `1440×900` 阅片画布宽占比 `≥68%`、顶栏总高 `≤88px`、`<1680px` 仅单侧栏、空工作空间首页项目数 `=== 0`、Follow 模式手动接管 `0 ms`。 | 专科模块与 3D 重建异常时可独立停用对应入口，不阻塞基础 2D 阅片与既有修订访问。 |
| **空间与定量精度** | 5 mm 跨入口测距误差 `≤1e-6 mm`；`CRLM-CT-1005` `(124,167,87)` 77 HU & 5 对象体素对照无偏差；FLIRT 混合手性配准标志点 `≤1e-3 mm` 且逆变换 `≤1e-6 mm`；肝脏 A/B 互换严格反号。 | 任何空间/网格/参考系不匹配一律 fail-closed 返回 `SPATIAL_MISMATCH`，严禁静默重采样或假设 HU。 |
| **性能与资源释放** | 冷缓存首幅可交互轴位 `p95 ≤ 3 s`；连续交互 `p95 ≤ 33 ms`；20 轮检查切换稳定期内存中位数增长 `≤ 10%`；MPR CPU 内存修掉 2× 重复；卸载后监听器、Cornerstone 卷、ToolGroup、标注数全为 `0`。 | `bounded-lazy-mpr` 与 `@cornerstonejs/tools` 均先经开关/实验对比达标后转正，异常可回退既有渲染路径。 |
