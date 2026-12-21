# Medical Spatial

## Agent-native 医学影像与空间计算基础设施：技术设计与实施计划

**版本** v0.9 Draft · 2026-12-15

**读者** 产品负责人、前后端工程师、医学影像算法工程师、Coding Agent

**状态** 首期设计与验收基线。接口、命令和端到端性能目标待工程验证。

v1.0 之后的交付顺序、任务依赖和验收方法见[下一阶段开发计划](next-phase.md)。

---

## 0. 执行摘要

**Medical Spatial Core 是主产品。** 应用开发者可以将阅片和标注能力嵌入已有工作台，研究人员可以通过命令行批量计算，Agent 可以根据空间评论观察影像并提出候选修订。各入口共享同一份医学资源、空间定义、操作与审核历史。研究人员能带走一个完整项目，在另一台机器上恢复现场并继续编辑。

Core 交付可复用的本地计算服务、TypeScript 和 Python 两套第一方 SDK、CLI、HTTP API、Skill，以及可按需嵌入的 Imaging/Annotation Engine。服务可在无界面、离线、无模型的环境中运行。多个宿主可以同时连接，每个工作空间只有一个写入服务。Python SDK 和计算 Worker 分别使用 `uv` 管理依赖。

**Medical Spatial Studio** 是第一方 Web 工作台，和外部开发者使用相同的 SDK、影像交互包及操作权限。首期客户端只交付 Web，支持浏览器里的键鼠操作和多视图阅片。**ClinMesh** 是未来的影像模块宿主。Core 先通过独立验收，再在宿主侧复用 ClinMesh 的 Pi Durable 会话、上下文管理、模型发现、思考强度和工具授权交互。

| 交付节点 | 使用者要完成的任务 | 验收证据 |
| --- | --- | --- |
| **Alpha 1 · Core 与最小工作台** | 创建研究项目，导入公开 CT 和 BINARY SEG，阅片、修正掩膜、重建、测量、重启恢复 | CLI 与原生浏览器 SDK 引用同一修订，重载后体素、空间、体积一致 |
| **Alpha 2 · 空间评论与人工审核** | 用户圈选并发送请求，继续阅片。Agent 独立检查多尺度影像，用户随时查看进度、跟随观察或停止任务，在原位审核候选 | 独立与共享视图、可定位的观察证据、复合操作回执、候选差异、人工裁决与研究运行回放 |
| **v1.0 · Core 独立发布与 Web 交付** | 换机继续研究、接入外部算法、嵌入完整编辑器，按需启用基于共享 Agent SDK 的助手 | 项目包离线往返、外部脚本、iframe 嵌入、默认肝脏案例、另一器官验证、助手集成测试及性能报告 |

肝脏是默认随附的研究案例。专科标签、练习和布局通过案例提供，通用算子适用于其他器官。专项分割模型接入留到 v1.0 后。参见[词汇表](../GLOSSARY.md)、[Core 产品边界](adr/0001-core-as-product.md)、[修订审核](adr/0002-revision-review.md)及[项目迁移](adr/0003-portable-projects.md)。

**性能设计**　优先支持 16 GiB 内存、4 GiB 显存的本地研究工作站。规则 CT 连续存储、只读映射，三视图共用一份卷。掩膜逐对象裁剪并按 8 层独立压缩，笔划只写局部变化。交互请求优先于后台重建。首屏、帧时间与内存的验收口径见[第 16.3 节](#163-性能预算与验收)。[架构决策](adr/0005-volume-and-mask-storage.md) · [一手资料与微基准](research/volume-performance.md)

## 1. 背景与目标

### 1.1 为什么需要新的基础设施

现有医学软件已经拥有成熟的渲染、分割和图像处理算法。问题并非缺少另一个 CT Viewer，而是这些能力往往以面向人的应用为交付边界：界面中的工具难以被程序发现，标注状态与具体渲染实现绑定，算法脚本难以复用编辑历史，不同模型和应用之间缺少一致的资源版本及空间语义。此类障碍使模型必须反复读取截图、模拟鼠标或临时编写数据转换代码，既浪费上下文，也容易产生不可复现的医学结果。

与此同时，通用前沿多模态模型能够观察影像、主动选择视角、调用工具、编写分析程序并迭代检查结果。但不能假设模型天然具有可靠的三维医学分割能力。真正值得建设的是一个能使模型充分利用视觉推理与确定性算法的环境，同时使所有修改都有严格的边界和独立验证。

传统标注工具的主要闭环是“影像 → 人工操作 → Mask”。本项目的目标是将其扩展为“医学资源 → 人或 Agent 观察 → 语义化操作 → 候选修订 → 重新观察与验证 → 人工审核 → 可复用成果”。

### 1.2 用户与使用场景

| 用户 | 首要工作 | 交付成果 |
| --- | --- | --- |
| 影像研究人员、标注人员 | 阅片、制作和修正三维标注 | 可验证的分割版本、标注差异 |
| 医学专业人员 | 观察三维解剖、空间测量与几何方案比较 | 经审核的研究用场景及测量 |
| 算法工程师 | 批处理、算法试验、误差评估 | 可复现实验与数据集 |
| Agent 开发者 | 通过结构化工具进行主动观察、编辑、计算 | 可追溯的操作轨迹及候选成果 |
| 应用开发团队 | 嵌入 Viewer 或调用医学计算能力 | 可复用专科工作空间 |

实际用户、成果审核者及负责部署的管理者应在后续试用中分别确认。当前 MVP 不承诺临床诊断、治疗决策或自动制定手术方案。

### 1.3 范围与非目标

P0 表示 v1.0 的交付范围，P1 表示后续扩展。Core 和 Web 工作台分别验收，Core 可先行发布。Web 工作台在无模型时支持全部确定性操作，Pi 助手按需启用。里程碑和任务依赖见第 15、18 节。

| P0 必须交付 | P1 后续扩展 | 暂不建设 |
| --- | --- | --- |
| 规则 DICOM CT、BINARY SEG 子集、NIfTI、原始空间与来源、MPR、Mask 编辑、三维表面、体积、距离、布尔运算、平面切割、修订与人审、独立 Core、SDK/CLI/Skill、嵌入包、外部 Agent、Web Studio 和可选 Pi | 高级 contour、区域生长、斜位、多期配准、DICOM SEG 互操作扩展、复杂切割、血管拓扑、远程计算适配、更多专科 | 原生桌面客户端、移动端适配、专用 AI 分割模型训练及权重分发、复杂模型编排、全量 PACS/HIS、患者业务管理、多租户 SaaS、数据交易、软组织有限元及真实生理仿真 |
| 共享本地服务、工作空间备份恢复、自包含项目包、本地独立认可、空间评论、Python SDK、外部算法结果提交、完整编辑器 iframe、从 ClinMesh 提取的共享 Agent SDK | 更多项目交换格式及专科编辑器 | 项目跨设备自动同步与双向合并、动态插件加载、插件市场、模型权重管理 |
| 独立与共享观察、多尺度证据、复合操作、Research Run、助手活动反馈、可选且逐次授权的隔离 Python 研究计算 | 更多复合观察模板 | Agent 自主批准、无约束宿主代码执行 |

首期以 CT 和已存在的参考分割为主；NIfTI 与规则三维 DICOM CT 为第一类输入。MRI 保持格式和空间协议兼容，但具体序列解释、强度单位、多期配准不作为 P0 承诺。非规则层间距、倾斜采集及未支持的压缩格式必须明确拒绝或通过经记录的转换处理，不允许静默误读。

## 2. 设计原则与验收约束

1. **Local-first**：原始医学数据默认不离开本地；计算、标注及阅片可在没有模型和网络服务时运行。
2. **Harness-agnostic**：Core 不引用 Pi、Claude Code、Codex、MCP 或某家模型 SDK；Studio 的 Pi 集成只是可替换消费者。
3. **Human-first, Agent-accessible**：用户可以顺畅直接操作；Agent 获得结构化状态、视觉证据和精确操作，不强制通过鼠标模拟。
4. **Data-oriented performance**：大体积影像与网格通过二进制文件、缓存与 TypedArray 流转；React 仅管理小型 UI 状态；禁止大数组 JSON/Base64 成为主通道。
5. **Spatial correctness**：所有可测量数据具有显式物理参考系、单位、索引约定及源版本；不确定空间关系时拒绝计算。
6. **Single authority**：持久化医学资源由 Core 管理，UI 预览和 Agent 草稿均不绕过它。
7. **Compose, don't reinvent**：复用 Cornerstone3D、SimpleITK、VTK；自研资源语义、编辑事务、工具协议、独立验证。
8. **Progressive autonomy**：从读取和候选修订开始；医学批准权限保留在人类，未来更高自主性必须通过评估与治理。
9. **Reproducible research**：记录输入资源、参数、软件版本、执行者和输出哈希，保证可重放、可比对和回滚。
10. **Dependency discipline**：每项新依赖须说明解决的问题、与现有能力是否重叠、性能/体积影响及退出策略。

## 3. 参考项目与技术选型

### 3.1 医学影像及计算项目

| 项目 | 真实定位与参考价值 | 决策 |
| --- | --- | --- |
| [Cornerstone3D](https://www.cornerstonejs.org/docs/getting-started/overview/) / [源码](https://github.com/cornerstonejs/cornerstone3D) | 医学影像前端 SDK，包含影像渲染、缓存、工具、分割与多视图联动能力 | 首期 CT 和体影像的浏览器渲染引擎，封装 core、tools 和 DICOM loader，按需加载扩展 |
| [OHIF](https://docs.ohif.org/platform/extensions/) | 基于 Cornerstone 的完整医学阅片平台，Modes、Extensions、Services、Data Sources 和工作流 | **参考，不 Fork，不整体引入**；研究视图布局、数据源、分割工作流及扩展边界 |
| [vtk.js](https://github.com/Kitware/vtk-js) | 通用浏览器科学可视化工具，Cornerstone 部分渲染能力建立于此 | 默认复用 Cornerstone 的已有集成；只有明确缺口才直接依赖 |
| [VTK](https://vtk.org/) | 原生网格、表面提取、几何处理及可视化算法库 | **采用** Python bindings，后端正式网格生成与几何计算 |
| [SimpleITK](https://simpleitk.readthedocs.io/en/master/fundamentalConcepts.html) | 医学影像物理空间、重采样、形态学、变换及配准 | **采用**；作为影像计算及几何一致性基础 |
| [NumPy](https://numpy.org/) / [SciPy](https://scipy.org/) | 数值、体素集合、距离变换 | NumPy 必须；SciPy 按算法需要引入 |
| [3D Slicer](research/slicer.md) | MRML 场景、Segment Editor、Markups、变换和统计 | 参考数据分层和交互语义，在开发环境独立核验坐标、掩膜和测量 |
| [PathJX-01 与 ClinMesh 的病理阅片](research/pathology.md) | 全视野切片图像（WSI）的金字塔、区域取图和原图锚点 | 后续扩展设计参考。P0 限定体影像专属接口的适用范围，病理组件按需独立接入 |
| [Slicer-Liver](https://github.com/ALive-research/Slicer-Liver) / [VMTK](https://github.com/vmtk/vmtk) | 肝脏规划、血管中心线及血管网络研究 | P1/P2 专科能力参考，不作为通用内核首期依赖 |
| [ITK-Wasm](https://github.com/InsightSoftwareConsortium/itk-wasm) | 浏览器及 WASM 医学处理 | 后续针对特定交互瓶颈做对照实验，不与 Python 后端重复实现全部算子 |
| [Orthanc](https://www.orthanc-server.com/) | DICOM 服务及 DICOMweb 互操作 | 外部数据源可选，不要求部署 |
| [Three.js](https://threejs.org/) | 通用 3D 渲染；已有实验中的轻量网格查看 | 保留原实验作为性能基线，不在 Studio 首期并行维护第二套主渲染器 |

**Cornerstone3D 和 OHIF 的关键区别**：前者是提供渲染与医学交互的 SDK，后者是利用 SDK 实现特定工作流的应用平台。我们需要控制自己的 Artifact、Command、UI SDK Bridge 与 Agent 观察体系，所以采用 Cornerstone3D 而不 Fork OHIF。此选择并不自动保证速度更快，需要同数据同硬件实测。

### 3.2 Agent-native 开发和运行项目

| 项目 | 采用方式 | 避免的误区 |
| --- | --- | --- |
| [Open Artifacts](https://github.com/openartifactsai/open-artifacts) | 借鉴本地服务、工具、宿主适配器和编辑器分层，以及按作者组织历史、恢复为新版本 | 医学写入必须经过 Core 的空间、权限、版本校验，文件监听不能识别审核人 |
| [ClinMesh](https://github.com/CaiZongyuan/clinmesh) | 复用 Pi Durable 集成与模型管理，参考既有影像加载和嵌入路径 | HIS 身份、会话与业务流程由宿主管理，影像操作授权由 Core 复验 |
| [shadcn/ui](https://ui.shadcn.com/docs/cli) + [UI SDK](https://ui-sdk.dev/) | 采用 UI SDK base 初始化项目；用统一行为、可访问性和 Agent Bridge 构建交互组件 | 不再并行采用 Base UI/Radix 作为主要 primitives；UI SDK 不代替医学 Canvas 渲染 |
| [UI SDK for Agents](https://ui-sdk.dev/docs/agents) | 组件可发现状态和 Action，面向 Agent 的 UI 操作 | 组件 snapshot 不能代替 CT 像素观察、医学坐标映射及医学操作授权 |
| [Hono 5](https://github.com/honojs/hono/releases/tag/v5.0.0) / [Hono CLI](https://hono.dev/docs/agents/cli) | ESM、HTTP adapter、schema validation；Coding Agent 的路由查看、无服务器请求测试、benchmark 等 | Hono CLI 是开发工具，不是供用户 Agent 使用的 Medical CLI；领域层不依赖 Hono handler |
| [CLI Anything](https://github.com/HKUDS/CLI-Anything) | 参考其 CLI harness 构建流程，交付真实命令、结构化 JSON、帮助、Skill 和 E2E 测试；实际执行仍调用本项目内核 | 不反向模拟自己可控制的软件，不为生成 CLI 引入第二份医学逻辑 |
| [Pi Durable](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md) | 通过 ClinMesh 已有实现接入持久对话、工具任务、授权等待与恢复 | 实验性 API 限于宿主集成层，医学修订和任务回执由 Core 管理 |

shadcn 4.24.0 发布说明确认 `ui-sdk` 可作为 `init`、`add`、preset 的 base（[release](https://github.com/shadcn-ui/ui/releases/tag/shadcn%404.24.0)）。截至编写日期，CLI 文档可能与发布说明不同步；开发时先确认实际锁定版本的 `init --help` 和生成的组件依赖，再提交锁文件。Hono 采用 5.x 经验证的安全补丁版本，不追随未验证的 `latest`；新 Handler API 仅在 adapter 内使用。Pi Durable 锁定确切版本和兼容性测试。所有生产依赖上线前建立许可证清单、SBOM 与升级策略。

### 3.3 已有实验基础：liver-atlas

参考 [README](https://github.com/CaiZongyuan/liver-atlas/blob/main/README.md) 和 [DATA.md](https://github.com/CaiZongyuan/liver-atlas/blob/main/DATA.md)。项目展示了十例公开 CT 的预计算分割、三维网格及标注比较实验，三例肝段实验、几何体积模拟和血管评估；Web 客户端采用 Vite、Three.js，使用裁剪预览、压缩 Mask 与相对空间网格。它证明了算法展示与评估方向的可行性，但不代表已有完整 DICOM 处理、可编辑版本管理或临床验证。

默认案例复用肝脏、血管与病灶的展示思路和测量口径。仓库中的 CT 是裁剪、窗化的 WebP，`.mesh` 使用相对坐标，`.mask` 包含参考与预测标签。默认案例从可追溯的原始 CT 和 SEG 构建，保留标签重叠。参考引导实验和自动评估分别报告，训练集重叠情况未知。选例与打包见第 16.1 节。

### 3.4 把 3D Slicer 的成熟行为转成验收用例

借鉴 3D Slicer 的场景组织、编辑规则和可编程测量。用 Slicer 5.12.4 作独立对照，记录版本、插件、网格和参数。Core 仍以不可变修订和 Operation Registry 管理医学数据。[源码依据与手算用例](research/slicer.md)

| 参考机制 | 在 Medical Spatial 中落地 | 最早验收 |
| --- | --- | --- |
| MRML 数据、显示、存储节点 | `ArtifactRef` 固定数据，`scene` 保存每个视图的显示参数，`AssetRef` 定位资产。掩膜、表面、测量通过源修订关联 | M3 同一修订保存两套布局和显隐，重启后独立恢复，体素摘要一致 |
| Transforms 与 Markups | 分别记录局部位置、所用变换与世界坐标。显示变换可撤销，固化到新采样网格时产生派生修订 | M0 先从 Slicer 世界 RAS 转 LPS，再逐点核对。交换变换顺序后即使距离一样也能发现错位 |
| Segment Editor | 分开指定参考网格、强度来源、可编辑 ROI、目标对象及覆盖策略。图层显隐只控制显示 | M2 肝脏显示或隐藏时补画病灶，肝脏体素差均为零。互斥分区联动变化可一起撤销 |
| 模块 Logic 与脚本接口 | 网页、CLI、Python 和 Agent 传入相同的输入引用、对象、算法版本和参数 | M3 先核对 Web 与 CLI，M5 加入 Python，逐对象核对数值、单位和来源 |
| Segment Statistics | 同网格下使用 Labelmap 统计对照二值掩膜。闭合表面的体积另列 | M0 对照体素计数和空间，M3 对照测量，M5 对导出回读复验 |

## 4. 总体架构

### 4.1 产品边界与依赖方向

```mermaid
flowchart TD
  ST[Studio Web 工作台] --> IMG[Imaging / Annotation]
  FRAME[嵌入完整编辑器的宿主] --> ST
  CM[ClinMesh 等宿主] --> AD[宿主适配器]
  AD --> IMG
  AD --> SDK[Medical SDK · TypeScript]
  ST --> SDK
  ST --> PA[宿主侧共享 Agent SDK 与影像工具适配器]
  CM --> PA
  PA --> SDK
  EXT[外部 Agent / 脚本] --> CLI[Medical CLI]
  ALG[外部算法 / Notebook] --> PY[Medical SDK · Python]
  CLI --> SDK
  IMG --> PORT[宿主注入的数据源与编辑操作]
  PORT --> SDK
  SDK --> API[Hono 5 HTTP Adapter]
  PY --> API
  API --> OP[Core Operation Registry]
  OP --> ART[Artifact + Revision Store]
  OP --> SP[Spatial Worker: NumPy / SimpleITK / VTK]
  ART --> DB[(SQLite + filesystem)]
  SP --> STAGE[暂存文件与结果清单]
  STAGE --> VERIFY[Core 校验]
  VERIFY --> ART
```

接入方式分为无界面 HTTP/SDK、可自定义界面的浏览器 SDK、完整 Web 编辑器三种。前两种由 Core 提供，第三种由 Studio 提供。Agent 工具可与三种方式组合。跨入口传递工作空间、项目、固定资源引用、操作回执和事件序号。当前视图动作通过显式授权的 live session bridge 暴露。

**独立性验收**　每个场景从空白工程开始，只安装该行所需的发布物。示例工程通过公开入口导入，CI 在隔离目录运行，防止工作区依赖提升掩盖缺包。前两类接入及外部 Agent 随 Core 验收，完整编辑器随 Web 验收。

| 使用者 | 所需能力 | 验收动作 |
| --- | --- | --- |
| 批处理脚本 | Core Service、Worker、SDK 或 CLI | 无浏览器进程时导入 CT 与 SEG，计算指定对象体积，重启后按固定修订重取结果 |
| Python Notebook | 已授权的本地服务、Python SDK 和可选 NumPy 支持 | 在独立环境读取指定对象的掩膜，复核体积，提交候选并用 CLI 查询同一修订 |
| 自有网页 | Imaging、按需加载的 Annotation、宿主数据源 | 在原生 DOM 容器中显示切片，切换检查后释放缓存。只读场景仅注入读取能力 |
| 自有标注工作台 | 上述浏览器包、Core 的读取与编辑能力 | 载入 CLI 刚创建的修订，提交一笔修改，收到持久化回执后报告已保存，CLI 能复查同一差异 |
| 希望直接使用完整编辑器的宿主 | Studio Web 页面或 iframe | 打开指定修订，定位评论，完成编辑并接收保存事件。此项随 Web 发布验收 |
| 外部 Agent | 已授权的 SDK 或 CLI、Skill | 读取可用操作，用裁剪图定位并编辑草稿，提审后重新查询人工裁决 |

### 4.2 运行单元

| 单元 | 所有者 | 责任 | 不负责 |
| --- | --- | --- | --- |
| Browser Renderer | Imaging/Annotation | GPU 渲染、工具交互、实时草稿预览、视图状态 | 权威资源版本、正式医学计算 |
| Core Service（Node + Hono） | Core | 权限、操作注册、持久化、资源查询、任务与事件 | React、LLM 推理、GPU 交互 |
| Spatial Worker（Python） | Core | 数据转换、医学空间算子、网格生成、headless observation | 对外认证、直接修改权威数据库 |
| Studio Web | Studio | 工作空间导航、布局、工具栏、差异对比与人工审核 | 直接操作数据库或启动本地进程 |
| Agent 宿主 | Studio 服务端适配器或 ClinMesh | 模型设置、Pi 会话、工具授权、上下文与恢复 | 代替用户批准医学修订 |

Core Service 管理 Python Worker 生命周期，独立启动时只需服务和计算依赖。开发时 Vite 代理 API。Web 发布时可由同一 Node 入口挂载 Studio 静态构建和可选的 Agent 路由。服务默认监听本机回环地址，CLI、外部宿主和 Studio 通过同一服务访问工作空间。浏览器刷新或关闭后，服务仍能完成已受理的计算任务。

**服务发现与写入权**　一个服务可管理多个工作空间。CLI 和具备本地进程能力的宿主先查找兼容实例，核对协议版本与目标工作空间，按需启动或连接。浏览器由 Web 宿主提供服务入口。独立运行和宿主管理两种模式共用以下规则。[共享本地服务决策](adr/0004-shared-local-service.md)

| 场景 | 处理与验收 |
| --- | --- |
| 两个宿主同时启动 | 打开工作空间前对规范化目录取得进程级排他锁，持有至关闭。竞争方连接已有服务。服务版本不兼容或暂不可达时报告占用与恢复建议，保留原写入方 |
| 同时打开不同项目 | 服务按每个宿主的授权范围过滤项目、资产、Job 和事件。缓存命中也复验权限。切换工作空间时重建订阅，不能沿用其他宿主的身份 |
| 最初启动服务的宿主退出 | 只释放当前连接。其余客户端及在途任务继续工作。宿主管理模式在连接释放、任务完成或可恢复后再停机，独立服务按显式停止命令退出 |
| 服务崩溃、发现记录过期 | 新实例取得写入权后校验工作空间身份和资产一致性，核对待恢复任务、暂存区及回执，再开放写入。客户端重连后按事件序号补读，避免重复提交 |

### 4.3 状态归属

| 状态 | 权威存储 | 生命周期 |
| --- | --- | --- |
| DICOM 原始字节、无损 CT、Mask、网格等 | Artifact Store 文件 + SQLite 元数据 | 长期、不可变 revision |
| 标注操作、草稿分支、审核请求与决定、认可版本指针 | Core SQLite | 事务化、审计、恢复 |
| 项目资源清单、空间评论、锚点、回复和候选关联 | Core SQLite | 随项目和固定修订追溯，独立于会话存续 |
| Research Run 的事件、观察与操作回执 | Core 事件记录与不可变资产 | 项目内有序追加。回放按当次授权范围读取证据 |
| 计算任务与幂等记录 | Core SQLite | 直到完成/失败/取消，可恢复 |
| GPU 缓存、鼠标交互、未提交笔划 | Imaging/Annotation Runtime | 临时，显式清理 |
| 已保存布局、相机、窗宽窗位 | Scene Artifact | 可恢复、版本化 |
| Agent 对话、工具任务及预算 | 各宿主的 Pi Durable 会话存储 | 关联 Core 操作回执，独立恢复 |
| 模型配置与凭据 | 各宿主的模型服务 | 影像模块仅接收授权范围及必要引用 |

### 4.4 外部宿主接入与 ClinMesh 验证

Alpha 阶段用最小宿主验证原生嵌入和无界面计算，v1.0 用第二个网页验证完整编辑器。ClinMesh 的业务接入另行安排。

| 接入方式 | 宿主提供 | 可获得的结果 | 可独立验证的场景 |
| --- | --- | --- | --- |
| 无界面计算 | 授权的工作空间、输入修订、参数 | 结果修订或 Job、可查询回执 | 关闭 Studio，调用体积、重建、观察及草稿操作 |
| 嵌入阅片与标注 | 挂载容器、受限数据源、取消信号、允许的操作 | 首帧显示事件、选区、修订变化、释放接口 | 切换检查立即取消旧请求，旧响应无法覆盖新视图 |
| Studio 完整编辑器 | 获准的嵌入来源、项目与修订、可选评论引用 | 现成的工具栏、阅片、编辑和审核界面，以及保存和关闭事件 | 从宿主打开指定评论，刷新后重新鉴权并回到同一位置 |

三种接入均可使用已授权的 Agent 工具。会话提供操作范围和观察预算，Core 返回观察、候选差异及提审事件。工具重放沿用既有回执，宿主会话结束后仍可查 Core Job。

ClinMesh 已有 `ImagingViewerSource.study`、`loadBlock(path, signal)` 和 `onFrameShown`。适配器可沿用其读取及取消方式，只有成功显示第一帧才上报显示事件。确认已阅、临床报告、就诊关系与岗位权限仍由 ClinMesh 处理。其 `frame-stack` 描述中的可空间距和标量层位置不足以恢复完整患者坐标。缺少原点、方向或可信参考系时，只开放已有依据的二维显示。启用 MPR、定量计算或三维编辑前，须从原始影像或经核验的几何描述建立 `RegularGrid`。[阅片接口](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/web/src/features/diagnostics/imaging/imaging-viewer.tsx#L9) · [影像契约](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/packages/contracts/src/imaging.ts#L138)

宿主将当前授权映射到影像工作空间及具体检查，Core 对每次请求复验范围。切换工作空间、检查或仿真 Epoch 时，适配器撤销旧会话的视图访问，清理订阅与缓存。迟到的事件只能关联原工作空间。ClinMesh 的临床助手按现有合同只接收可见的结构化事实。Studio 公开研究案例的像素观察授权单独管理。[ClinMesh Agent 集成约定](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/docs/architecture/agent-integration.md#L69)

**跨宿主验收场景**　最小宿主先打开检查 A，发起慢速切片请求并提交一次重建。请求返回前切到检查 B。此时 A 的图像、进度与首帧回调都不能更新 B。切回 A 并重新取得授权后，按 `jobId` 找回同一结果。已保存状态以 Core 回执为准，超时先按原幂等键查询或重试。宿主可用该状态提示用户处理未保存的笔划。[Open Artifacts 嵌入与保存通知](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating/embedding.md#L150)

## 5. Artifact Core 与数据契约

### 5.1 最小资源模型

| Kind | 内容 | 关键约束 |
| --- | --- | --- |
| `study` | 检查及序列索引 | 一个检查可有多序列，明确源引用 |
| `volume` | 原始或标准化规则体数据 | 真实空间、强度转换、单位、dtype |
| `segmentation` | 分割集合及每个 Segment 的 mask | 明确标签语义、参考 volume、允许重叠策略 |
| `mesh` | 三维表面 | 绑定固定的 segmentation 修订、segmentId、坐标、算法与简化参数 |
| `annotation` | 点、测量标记、轮廓 | 空间参考、平面定义及几何参数 |
| `geometry` | 平面、区域、路径 | 可用于确定性计算，显式单位 |
| `measurement` | 量化结果 | 数值、单位、定义、源版本、算法版本 |
| `scene` | 布局、视角、资源引用 | 仅保存呈现与引用，不复制原始影像 |
| `research-run` | 一次研究运行的证据清单 | 指向固定事件范围、输入输出、观察和审核引用。运行中的进度来自事件流，归档时生成不可变修订 |

未来 `slide`、`registration`、`vascular-tree` 等作为新增类型。`volume` 表达规则三维采样，`slide` 表达一次玻片扫描。项目、场景、固定修订、授权、评论、审核和研究运行可复用，几何与取图能力由资源类型声明。病理接入见[扩展设计](research/pathology.md)。

### 5.2 Schema 示例（项目拟定接口）

```ts
type ArtifactRef = { id: string; revision: number }
type Vec3 = [number, number, number]

type PatientSpatialReference = {
  frameId: string
  dicomFrameOfReferenceUID?: string
  coordinateSystem: 'LPS'
  unit: 'mm'
}

type RegularGrid = {
  spatial: PatientSpatialReference
  dimensionsXYZ: [number, number, number]
  // Matrix storage: row-major. Maps zero-based voxel center [i,j,k,1] to LPS mm.
  voxelToWorld: number[] // exactly 16 finite values
  storageOrder: 'x-fastest' // flat offset = x + nx * (y + ny * z)
  dtype: 'int16' | 'uint16' | 'float32' | 'uint8'
}

type AssetRef = {
  assetId: string
  sha256: string
  mediaType: string
  byteLength: number
}

type Artifact = {
  schemaVersion: 1
  id: string
  revision: number
  kind: string
  name: string
  sources: ArtifactRef[]
  assets: AssetRef[]
  spatial?: PatientSpatialReference // P0 患者空间的资源示例，其他空间按 kind 扩展
  provenance: {
    operationId: string
    operationVersion: string
    engineVersion: string
    parametersHash: string
    actorId: string
    createdAt: string
  }
  payload: unknown // kind-specific validated discriminated union in production
}
```

通过 Zod 或兼容 Standard Schema 的单一 schema 源构建 TypeScript runtime validation、JSON Schema 和 SDK 类型；为跨语言 Worker 生成或验证同一 JSON Schema。禁止只有 TypeScript 静态类型而没有运行时检查。`AssetRef` 不暴露任意用户文件路径给 Agent。所有输入输出必须包含 `schemaVersion`；新增字段兼容旧读者，破坏性变更走迁移与版本协商。

### 5.3 空间不变量

- 患者空间以 LPS 毫米表示。DICOM、NIfTI、Cornerstone、VTK 与 Slicer 的坐标和索引约定由适配器显式转换。Slicer 世界 RAS 点 `(x,y,z)` 转为 LPS 时取 `(-x,-y,z)`。从局部点出发时先应用父变换链。
- 其他参考系使用独立的空间契约。未来病理观察锚定扫描修订和参考图像素，物理测量依赖可信标定。跨参考系投影要求可验证的映射，项目关联仅提供导航。
- 规则网格使用可逆 affine；数组的存储顺序与数学坐标分别声明。SimpleITK 的索引顺序与 NumPy 数组顺序必须通过测试明确转换。
- 不以 SliceThickness 直接代替真实层间距；按物理位置排序，检查方向、重复帧、缺片、不规则间距及 Frame of Reference。
- CT 需记录每帧必要的 Rescale Slope/Intercept 等映射，展示的窗宽窗位不得改变权威数据；MRI 不强行解释为 HU。
- NIfTI 的 qform/sform 选择与单位需明确处理；发生矛盾时报告并拒绝静默覆盖；无 DICOM Frame UID 时使用本地 frameId，不能伪造互操作关联。
- 同一 Frame 并不意味着采样网格相同。布尔、体积差异等网格级计算必须校验 grid 或显式重采样；Mask 使用最近邻等适当方法并记录处理。
- CT 首批限定规则的单帧序列。增强多帧 CT、非规则体、倾斜采集和未支持的压缩格式应显式报错。SEG 的多帧组织按第 5.4 节单独解码。
- 影像、Mask、mesh、annotation 的位置均须能映射到明确的物理参考系。二维观察附带像素到世界坐标的映射，三维投影按第 10.1 节提供相机和拾取信息。

### 5.4 文件与存储策略

**三层存储**　原始输入证明来源，计算数据定义当前修订的精确内容，派生缓存加速读取。项目包和备份按内容摘要复用资产。清空缓存后，固定修订的体素、空间、测量及审核证据必须可复现。[存储决策](adr/0005-volume-and-mask-storage.md)

| 层 | 数据布局 | 生命周期 |
| --- | --- | --- |
| 原始输入 | 保留原始 DICOM、SEG、NIfTI 字节、索引、许可与来源摘要 | 随来源引用和保留策略保存 |
| 计算数据 | 规则 CT 连续数组及版本化清单，分割使用第 7 节的检查点和补丁。正式表面、测量和场景绑定具体输入修订 | 不可变，按内容去重。原件已满足读取契约时可直接引用有效载荷与偏移 |
| 派生缓存 | 重切片、显示用组合标签、预览网格与缩略图，按源修订、空间、参数、算法及显示质量分键 | 容量受限、可回收。已纳入审核证据的观察图转为固定资产 |

CT 采用小端、C 连续的 `[z,y,x]` 数值数组，X 方向相邻体素连续。清单包含格式版本、形状、类型、字节偏移、长度、`voxelToWorld`、参考系、逐帧强度变换和摘要。首选保存原始解码后的整数样本和逐帧映射，算子按所需范围转为 HU，避免整卷常驻 Float32 和截断非整数 HU。导入期一次性规范化压缩或非连续输入，按层写入暂存文件，核对长度和摘要后发布。NIfTI 和 DICOM SEG 作为交换格式。首期保留原生分辨率，额外分辨率按需派生，远程分块存储留待实测访问模式需要时引入。

**首个输入验收从 M0 开始读取多帧 BINARY SEG。** 仅接受经验证的传输语法、可定位至所选 CT 的引用关系和可精确映射到该网格的帧。允许稀疏层、乱序帧和不同分割对象重叠。每个对象按独立二值掩膜解码，逐帧核对 Segment Number、源实例、空间参考系、方向、间距及位置。对合法省略的空层补零，无法确定帧归属、重复冲突或几何矛盾时拒绝整次配对。按源 SOP、对象编号和帧保留追溯关系。[DICOM Segmentation IOD](https://dicom.nema.org/medical/dicom/current/output/chtml/part03/sect_A.51.html)

异网格 SEG 返回 `SPATIAL_MISMATCH` 并报告差异。扩展支持时以独立修订记录显式重采样。未支持的 FRACTIONAL、LABELMAP 或传输语法返回 `UNSUPPORTED_FORMAT`。NIfTI 以逐对象掩膜及标签清单保存重叠，SEG 导出按已验证子集保留源引用和标签语义。两条路径均做回读对照。DICOM SR 留待后续。

建议 SQLite 保存 `artifacts`、`revisions`、`assets`、`revision_assets`、`source_edges`、`operations`、`jobs`、`drafts`、`review_requests`、`review_events`、`events` 和 `approved_heads`。文件保存在受控工作空间下，以内容哈希去重。SQLite 启用外键并定义日志、同步、备份与迁移策略。上传或导入先写临时文件、校验哈希、在同一文件系统原子改名，再提交数据库事务。启动时检查一致性，回收孤立文件前排除有效引用与进行中的任务。通过故障注入验证各阶段的恢复行为。

```text
workspace/
  core.sqlite
  assets/sha256/ab/cd/<hash>
  staging/<operation-id>/...
  cache/derived/...
  exports/...
```

宿主在影像工作空间外保存自己的会话与模型设置。磁盘配额、临时文件回收、导出权限、保留策略以及备份校验属于 P0 基础设施。GC 按修订引用图、进行中的备份和保留策略检查共享资产。

**工作空间备份与恢复**　`workspace.backup` 取得一致的 SQLite 快照，固定该快照引用的不可变文件，逐项复制并验证摘要，写入版本与校验清单。完成前保留引用。换机时先停止原写入服务，`workspace.restore` 在空目标目录中暂存和核验备份，成功后按原工作空间 ID 打开。项目 ID、修订、草稿、评论、本地认可版本、审核记录和操作回执均延续原状态。目标已有数据或同一工作空间正在运行时拒绝覆盖。恢复后重新授予宿主连接权限，按第 9.2 节核对未完成任务，避免重复写入。项目协作交接使用第 5.6 节的项目包。

### 5.5 修订、草稿与审核

首期以整个 `segmentation` 为审核单元，同一修订内的 `segmentId` 标识具体对象。一笔可以只改一个对象，提交后仍能完整还原该集合及重叠关系。每份资源独立分配唯一修订号，父子关系显式记录，编号大小只反映分配顺序。`ArtifactRef` 在已授权的工作空间内解析。跨宿主传递引用时同时携带工作空间标识。[决策依据](adr/0002-revision-review.md)

```ts
type Draft = {
  draftId: string
  base: ArtifactRef                 // 起点，可为尚未批准的导入版
  baseApproved: ArtifactRef | null  // 开稿时的认可版本
  head: ArtifactRef                 // 本草稿最后保存的内容
}

type ReviewRequest = {
  reviewId: string
  draftId: string
  base: ArtifactRef
  baseApproved: ArtifactRef | null
  candidate: ArtifactRef
  contentHash: string               // 覆盖网格、标签语义及逐对象掩膜清单
  validationId: string              // 绑定上述修订和摘要的校验结果
}
```

| 动作 | Core 检查与状态变化 | 失败或重试 |
| --- | --- | --- |
| 导入 | 建立可直接查看、测量的来源修订。每份分割的 `approvedHead` 初始为空，可从来源开稿并原样提审 | 读取认可版本时明确返回空值，界面标明“参考分割” |
| 开稿与保存 | 从固定修订开稿，记录当时的认可版本。提交时比较 `target` 与该草稿的 `head`，追加子修订并推进该草稿 | 同一草稿的过期写入返回 `REVISION_CONFLICT`，不同草稿可并行 |
| 提交审核 | 原子确认候选仍为该草稿头，固定候选、摘要、基线和校验报告，冻结草稿。审核时对比当时的认可版本，首次审核对比导入来源 | 继续修改需另开草稿。新内容需要新校验和新提审 |
| 批准 | 在事务内核对人工审核身份、待决状态、候选摘要及校验通过的证据。以 `baseApproved` 为预期值更新 `approvedHead`，同时写入审核事件和回执 | 首次批准也比较空值。基线已变则返回冲突，保留候选供重新比较、开稿和提审 |
| 拒绝 | 记录审核者、时间、理由和候选引用，关闭该请求 | 认可版本保持原值。已裁决请求仅允许同键同参重放原回执 |
| 恢复 | 从当前基线开稿，按指定旧修订的内容生成新修订，记录 `restoredFrom`，按同一流程提审 | 内容相同返回无变化回执。历史审核决定仍绑定原修订 |

审核事件单独追加，保存执行者、时间、请求、结论、理由和校验依据。读取时按请求显示待审、已批准或已拒绝，另行标识当前认可版本。单人研究模式允许有审核权的作者显式批准自己的候选。Agent 在审核流程中的权限止于提审。人将 Agent 的部分改动采纳到草稿时记录来源，最终批准针对完整候选。历史面板可按作者和操作归组展示，逐笔记录、固定引用及审核证据长期可追溯。

**并发验收例**　人工和 Agent 同从已认可的 `r10` 开稿，分别得到 `r11`、`r12`。批准 `r11` 后，审核 `r12` 时发现基线过期。即使两次编辑的区域分离，也须以 `r11` 为基线重新比较并提审。重试批准 `r11` 的原请求返回同一回执。旧的 `r10` 测量仍引用 `r10`，界面将其标为历史结果。派生缓存键包含输入哈希、对象标识、算法和参数版本。

**误改与恢复验收例**　用户发现 `r11` 改错了肝脏边界。若只需撤回该处修改，从 `r11` 开稿应用选区的逆补丁，验证补丁前值并保留其余区域。若要恢复整个 `r10`，则生成父修订为 `r11`、`restoredFrom` 为 `r10` 的新修订。两种操作都先显示相对 `r11` 的体素增删、受影响对象和体积变化。审核前默认读取仍返回 `r11`，批准后旧测量和原审核事件仍可按引用重现。

### 5.6 研究项目与项目包

工作空间管理本地身份、权限和资产。研究项目组织一次研究所用的检查、固定修订、场景、编辑与协作记录。单个项目可跨多次检查。导入影像、创建草稿、记录评论时明确所属项目，`project.inspect` 列出项目入口场景、资源及其来源。`ArtifactRef` 在授权上下文内解析，跨项目调用同时指定 `workspaceId` 和 `projectId`。项目身份本身不授予访问权。

**项目包清单草案**　`manifest.json` 给出 `schemaVersion`、来源项目、导出快照标识、入口场景、各类记录的索引和资产清单。每项记录有包内唯一引用，所有关系通过这些引用解析。物理封装方式在大病例流式读写测试后确定。

| 内容 | 导出时要保留的关系 | 导入校验 |
| --- | --- | --- |
| 检查、体影像、分割 | 原始输入、物理参考系、网格、标签及各对象掩膜 | 文件长度和哈希、源序列、空间一致性、重叠关系 |
| 资源和编辑历史 | 固定修订、父修订、恢复来源、操作与算法版本、检查点和补丁 | 依赖可解析、历史无环、重放后摘要匹配 |
| 场景与派生成果 | 视角、窗宽窗位、表面、测量及各自输入修订 | 能打开原场景，旧测量仍指向原输入 |
| 协作历史 | 评论与锚点、回复、候选关联、审核记录及校验依据 | 原作者与来源可追溯，锚点落在原参考系，审核记录匹配具体内容 |
| 研究运行 | 已归档步骤、交付的观察、代码与环境摘要、操作回执和相关审核事件 | 重建证据引用与事件顺序。离线回看只读，导入时保持脚本为静态资料 |

1. `project.export` 固定一致的快照，从项目清单追溯所有需要的修订和资产。导出期间保留这些引用，按内容哈希去重并流式写入。导出中发生的新编辑归入下次快照。缺少依赖或无权导出时返回明确错误，只有通过完整性校验的项目包才可见。
2. 项目包仅携带已保存的研究内容。本机授权、模型凭据、Pi 对话、运行中的任务、会话投递地址、临时路径和 GPU 缓存在原宿主管理。工作空间备份以第 5.4 节为准。
3. `project.import` 在暂存区验证版本、大小、摘要、引用与空间，分配新的本地项目 ID，重建包内引用，按第 5.4 节原子发布。保留原始项目 ID、历次来源、导出时间、快照标识、清单摘要和修订映射。两边各自编辑，后续修改仅作用于本地副本。
4. 同一导入请求按幂等键返回原副本和回执。新请求导入同一来源快照时，在调用方有权访问的项目中按来源和摘要查重。提示可打开已有副本或显式另建副本。另建时使用新请求和新项目 ID。原副本即使已有本地修改也可完整保留。项目重名仅提示名称冲突。
5. 来源审核记录按原作者、时间、候选和决定只读展示。原认可修订映射为本地参考版本，可立即阅片、测量和开稿。每份导入分割的本地 `approvedHead` 初始为空。首次审核以本地参考版本作对照，允许对它原样提审，由本地审核者按第 5.5 节显式批准。源工作空间的待办和会话投递记录仅作历史依据，本地继续操作须重新授权。

**交接验收**　A 导出已批准的 `r11`，B 断网导入并定位历史评论。B 的界面显示“来源已批准 · 本地待认可”，原掩膜摘要、历史测量和锚点一致。B 可据此编辑，A 的认可版本仍指向原 `r11`。用同一数据演练工作空间备份恢复时，原项目身份和本地认可状态应直接恢复。

Open Artifacts 的完整归档包含内容、评论和历史，导入时重新分配本地标识。它当前使用普通 ZIP，设有 4 GiB 和 65,535 个文件的限制。影像项目选型时要用超过这两项规模的测试样本验证流式读写、容量提示及失败清理。[归档实现](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/packages/server-sdk/src/zip.ts#L8) · [导入实现](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/packages/daemon/src/artifact-import.ts#L103)

## 6. Imaging Engine：高性能医学渲染内核

### 6.1 职责与接口边界

基于 Cornerstone3D 提供非 React 的 `ViewerController`，首期面向体影像的 stack、MPR、体渲染和表面显示。宿主通用接口只要求打开固定修订、挂载、状态订阅、定位和释放。窗宽窗位、十字线和三维表面属于体影像能力。未来病理视口通过独立控制器提供金字塔、局部缩放和比例尺。浏览器负责高频交互，React 和 UI SDK 订阅轻量状态。正式表面由原生 VTK 生成。

```ts
interface ViewerController {
  open(volume: ArtifactRef): Promise<void>
  attachViewport(config: ViewportConfig): Promise<void>
  setLayout(layout: string): void
  setWindowLevel(viewportId: string, width: number, level: number): void
  setCrosshair(worldLPS: Vec3): void
  setSegmentVisibility(segmentId: string, visible: boolean): void
  setSegmentOpacity(segmentId: string, opacity: number): void
  focus(target: ArtifactRef | Vec3): void
  snapshot(): ViewerState
  subscribe(listener: (state: ViewerState) => void): () => void
  dispose(): void
}
```

P0 功能：文件/服务 loader、原始 CT 轴位/冠状/矢状、多视图联动、窗宽窗位、缩放平移、方向标记、十字线、切片导航、基本 ROI/距离、Mask 叠加与显隐、三维模型旋转/缩放及透明度。P1：体渲染高级 transfer function、斜位、复杂曲面及多期同步。P0 可交付基本 volume rendering，但不能让它阻塞核心 CT + Mask + mesh 闭环。

### 6.2 资源加载与性能

512×512×600 的 Int16 CT 占 300 MiB。全卷 Uint8 掩膜每个占 150 MiB，100 个合计约 14.65 GiB。首期采用切片优先、共享卷和按需合成显示层。Cornerstone 的图像缓存计数之外还要统计整卷副本、解码临时数组、显示层、网格与 GPU 纹理。[源码依据](research/volume-performance.md)

1. **先显示可用轴位。** 首次打开按固定修订请求当前原始分辨率切片及必要元数据，再沿滚动方向预取相邻层。快速跳转时取消过时预取，合并对相同帧的并发读取。首屏计时使用已验证的真实切片。占位帧、降采样图和有损预览仅供导航，测量、编辑定位和 Agent 观察须验证所需帧与映射。
2. **共享卷。** 在同一渲染上下文中，stack 与 MPR 复用 imageId、切片和 volume，按操作优先级补齐缺帧。局部取值和画笔使用 VoxelManager，禁止在滚动、悬停和画笔路径调用 `getCompleteScalarDataArray()`。十字线联动在本地执行。关闭最后一个使用者后释放卷引用，再核对图像缓存回落。
3. **显式计算显存。** 上传前核验 WebGL2 的纹理维度和实际类型。单分量 16 位卷约 300 MiB，回退到 32 位约 600 MiB。为帧缓冲、可见掩膜和网格单独预留空间。超预算依次回收不可见图层、停止预取、降低预览网格细节，再切换为 Core 提供的全分辨率局部重切片。仅启用具备可靠空间映射的工具。
4. **按需加载运行库。** 首屏加载阅片与必要解码能力。用户进入编辑或三维视图时再加载相关工具及网格资源。浏览器解码移至 Web Worker，独占缓冲区可转移所有权。跨宿主可用性以常规二进制接口为基线，iframe 可独立运行。
5. **局部刷新。** Controller 管理 Canvas，React 只保存布局、选区和工具状态。指针移动只刷新脏区域，预览表面节流更新，正式网格异步重建。
6. **释放资源。** 页面隐藏时暂停绘制和预取。切换检查或关闭标签页时取消视图读取、清理订阅并释放缓存，GPU 上下文丢失后从固定修订恢复。已受理的 Core Job 由显式取消操作控制。

### 6.3 渲染实现的验证顺序

先用一例公开原始 CT 与已知标签验证方向/空间；再跑 300、600、1000 层测试档（以实际数据为准）。同设备对比 Cornerstone 最小示例与本项目 Workbench；OHIF 或 liver-atlas 只在视图功能、输入及网格复杂度匹配时作合理对照。确认复杂三维编辑与 GPU 容量后再考虑直接 vtk.js 或 ITK-Wasm 扩展。

## 7. Annotation Engine：交互式标注内核

### 7.1 三类对象与编辑表达

`annotation` 为点、线和轮廓等矢量标记，`segmentation` 是分割集合，`geometry` 是平面、曲线和三维区域。集合内每个 Segment 拥有一份独立的二值掩膜，共用参考网格。肝脏、病灶和血管允许共享体素，互斥分区另设显式约束。

**掩膜检查点**　按对象记录全局体素坐标下的半开包围盒、参考网格和局部尺寸。沿 X 逐行按低位在前打包，每行末尾空位补零。局部 Z 轴每 8 层形成一个独立的 Zstd 等级 1 压缩帧，尾块按实际层数保存。每对象的块集中写入一个不可变资产，索引记录层范围、偏移、压缩及展开长度和校验值。空对象只存元数据。包围盒外初值为零，补丁可以扩展范围。索引与编码版本入清单，Worker 解码后返回请求范围的二进制数据。

**显示与编辑**　隐藏对象只保留元数据和压缩引用。只展开当前编辑对象的活动区域。以包围盒筛选可见对象，再用体素交集判定能否共享显示标签层。重叠对象分层或按当前切面合成，拾取时返回命中的全部对象。编辑仅更新受影响区域，互斥约束引发的联动修改在同一提交中验证。切换显隐和颜色仅影响显示。

十例公开派生数据的 50 个对象中，8 层与整对象压缩的载荷分别为 0.558 和 0.542 MiB。内存中随机取层的 p95 分别约 0.110 和 0.805 ms。Zstd 解码依赖只进入 Worker，M0 复测原始 SEG 和高噪声掩膜。[数据与复现方法](research/volume-performance.md)

首期工具：Select、Brush、Erase、Scissors/Polygon、基础测量、分割导入与标签管理、Undo/Redo、局部 Mask 运算。随后扩展 contour interpolation、区域生长、三维笔刷、形态学和批处理。优先复用 Cornerstone Tools 的输入和显示机制；所有可持久化改动必须经过自研编辑事务。

### 7.2 Command 与 Patch

```ts
type EditCommand = {
  commandId: string
  idempotencyKey: string
  target: ArtifactRef // 带修订号的预期草稿头，提交时原子比较
  draftId: string
  type: 'segmentation.paint' | 'segmentation.erase' |
        'segmentation.applyPatch' | 'annotation.createContour'
  parameters: unknown
  // actor identity is derived from authenticated context, not trusted from input
}
```

一次笔划是一个逻辑操作：pointerdown 捕获源 revision 与坐标变换，pointermove 仅更新局部 overlay，pointerup 生成几何命令及受限 voxel patch，服务端校验 target/grid/version/ROI/配额/权限并正式应用。对像素或画布坐标，必须提供 observation/viewport revision 及映射；若视图已改变则返回 `STALE_OBSERVATION`。API 可接受患者 LPS mm 点集、明确的切片平面或体素区域；brush 半径使用 mm 而不是屏幕像素。

**增量写入**　Worker 在原始网格上光栅化几何命令，得到正式结果，客户端按回执校正预览。对于二值分割，补丁记录 `segmentId`、全局半开范围、源修订、前后摘要和变化位的 XOR。稀疏变化用连续游程，密集变化用局部位图，取实际编码较小者。只有前值与预期匹配时才能应用。相同补丁可在校验后逆向使用，选择性撤销先检查目标体素的当前值。命令与补丁同时出现时只应用一次正式结果。

**内容摘要**　按全局 Z 和 X 行顺序对规范位图分层求摘要，固定行填充和空层表示。对象摘要绑定网格、语义和有序层摘要，集合摘要按稳定对象 ID 汇总。只重算变化层及其上级摘要。改变包围盒、重新压缩、生成检查点后逻辑摘要应相同。物理资产 SHA-256 单独校验。体素计数按增删量更新，提审时从固定修订独立复核。

**提交与背压**　每份草稿串行提交，上一笔的回执确定下一笔的预期头。逐笔保留操作和幂等键。最多允许 8 笔或 8 MiB 未确认补丁，任一达到上限就暂停接收新笔划并显示保存进度。当前单笔超限时单独暂存并等待回执。发生冲突、超时或断连时保留预览，先按原键查询再决定重试。保存、提审、导出都要等待相关操作取得回执。浏览器崩溃恢复以最后一次成功回执为界。

**检查点**　按对象从最近的不可变检查点重放补丁。初始触发条件为累计 64 笔、补丁载荷达到 `max(1 MiB, 上次检查点大小的 25%)` 或单次回放超过 100 ms，任一满足即排队。后台按固定修订生成新检查点，校验逐层摘要后原子登记，保留原有修订与审核引用。每份草稿最多排一个待执行的检查点任务。中断时仍可沿旧链恢复。M2 以短笔划、跨边界扩张、整对象擦除、重叠和并行草稿校准这些触发值。

### 7.3 Undo/Redo、冲突和失败处理

- 未提交笔划取消：仅清除 preview。
- 已提交草稿撤销：生成新的可审计修订，保留历史；Redo 仅在明确分支状态下可用。
- 两个调用者修改同一草稿头时，后到者收到 `REVISION_CONFLICT`，需重新观察或 fork。不同草稿间的冲突在批准时按第 5.5 节裁决。
- Worker 失败/超时：不推进 head；UI 保留未提交的安全预览并提供重试/放弃。
- Agent 草稿提交后：医生可以并列查看 CT、前后 Mask 和差异范围，拒绝则不改变当前认可版本。
- 对批准操作校验审核者角色，绑定草稿哈希、源 revision 与批准参数，防止检查后被替换。

## 8. Spatial Engine：确定性医学计算 SDK

### 8.1 算子目录

| 优先级 | 算子 | 主要输入 | 产出与约束 |
| --- | --- | --- | --- |
| P0 | `spatial.transformPoint`, `resample` | frame/grid/transform | 坐标或新 volume/mask；明确插值 |
| P0 | `segmentation.union/intersect/subtract` | 同 grid 的 masks | 新草稿或派生 Mask；不原地改源 |
| P0 | `segmentation.components` | binary mask | 连通域统计、候选分区；记录连接定义 |
| P0 | `spatial.volume` | mask/grid | mm³ / mL，明确定义及输入 revision |
| P0 | `spatial.distance` | 点/表面/标签 | mm；明确点距、最小表面距或其他定义 |
| P0 | `spatial.reconstruct` | mask | VTK 表面提取、可选平滑简化，绑定 Mask |
| P0 | `spatial.splitByPlane` | mask + LPS plane | 两份互补区域及体积；记录边界规则 |
| P1 | `morphology.*`, `regionGrow`, `interpolate` | mask/image/seed | 草稿；物理参数、增长限额 |
| P1 | `register`, `vascular.centerline`, `territory` | 多期/血管 mask | 变换、中心线和研究性空间区域 |

NumPy 负责数值及集合运算，SimpleITK 负责医学空间、重采样和形态学。VTK 默认用 Flying Edges 重建单对象表面，Marching Cubes 用作对照。正式网格的科学交换候选格式为 VTP，GLB 用作派生显示格式。SciPy 按距离变换等实际需求引入。全量体素运算优先使用原生库，额外加速方案由性能剖析结果决定。

### 8.2 定量定义与验证

对规则网格、全体素 binary mask，体积为 `count(mask > 0) * abs(det(affine[0:3,0:3]))` mm³；除以 1000 得 mL。分数 Mask 使用明确的加权规则（暂不支持就拒绝）；不规则体必须先显式标准化。每个算子记录算法版本、容差、单位和输入哈希。网格简化和平滑可能改变表面体积，不能替代 Mask 体积。距离必须明确是点到点、体素中心距离、表面距离或其他定义，并记录网格近似误差。三维切割的预览可用 GPU clip plane；正式计算使用原始网格中的体素中心及明确边界归属规则，验证两个输出无交集、并集等于原 Mask。几何保留体积不等于功能储备或临床安全性。

### 8.3 Worker 协议

**首期固定 stdio JSONL 控制消息和文件引用。** 每个 Job 携带 `operationId`、`operationVersion`、`jobId`、`inputs`、`parameters`、`outputDir` 和 `limits`。stdout 只发进度、结果清单及结构化错误，诊断日志走 stderr。Core 负责授权、解析受限文件引用、固定输入资产和创建独立暂存目录。Worker 只读输入，输出写入暂存区，Core 校验后事务发布。取消时确认任务已停止再释放映射、引用和临时文件。崩溃按第 9.2 节恢复。

| 通道 | 数据通路与复制边界 |
| --- | --- |
| CT → Worker | 对已校验的连续数组使用 NumPy 只读内存映射。按 ROI 或切面访问，沿 Z 顺序扫描统计。矢状面等非连续读按相邻切面合并。重采样、强度转换和原生库需要连续输入时，只为所需范围分配缓冲区 |
| 掩膜 → Worker | 先定位相交对象和 Z 块，解压必要位图后按需展开。布尔和计数可直接处理已对齐的位图。表面用 VTK Flying Edges 对单对象的局部二值场提取 0.5 等值面，边界按背景补一圈并修正裁剪原点，验证方向、边缘接触及退化三角形 |
| Core → 浏览器 | 轴位按帧传输，无损二进制优先。连续且字节布局明确的资产支持 HTTP Range，压缩掩膜按索引读取并由 Worker 返回请求范围。冠状、矢状面优先用共享卷重切，降级时批量请求相邻切面 |
| Core → Python SDK | 默认经授权二进制流按 ROI 或整卷读取，显式调用 `to_numpy()` 才分配目标数组。首期本机映射仅用于受管 Worker，外部客户端复用现有资产权限和读取协议 |

**资源调度**　Core 先启动一个轻量交互 Worker，重建、批处理或导出时按需拉起一个后台 Worker。VTK 和 SimpleITK 按算子延迟加载。默认同一时间仅运行一个重型任务，为交互保留至少两个 CPU 核心的并行余量，限制原生线程池与峰值内存。进程之间共用文件页，映射页驻留、解压、数组转换和 GPU 上传都计入相应资源测量。

优先调度当前切片和草稿提交，其次为用户发起的计算，最后是预取、预览重建与批处理。交互积压时暂停新后台工作并合并过时预览。长任务在块边界检查取消，无法及时中断的原生调用在独立后台进程中执行。超出预算先缩小批次，仍无法满足则在分配前返回 `LIMIT_EXCEEDED`，附预计需求与可缩小范围。

### 8.4 外部算法的读写契约

M1 起内置算子声明版本、输入和输出 schema、空间约束、资源限额、执行模式及来源信息。Core 在启动时注册受控实现并调用 Worker。v1.0 允许独立 Python 脚本等外部程序经公开接口提交结果，程序在调用方环境执行。

| 阶段 | 调用方 | Core |
| --- | --- | --- |
| 获取输入 | 通过 SDK 或 HTTP 请求已授权的固定修订、对象与 ROI | 返回可读取的资产、摘要、网格、单位和裁剪到原图的变换，记录输入范围 |
| 交回结果 | 将输出流式上传至暂存区，再调用 `algorithm.submitResult` | 接收输入引用及摘要、算法名与版本、参数、结果类型、网格、资产引用和幂等键。修改分割时还需 `draftId` 和预期草稿修订 |
| 校验发布 | 按回执查询 Job、差异和失败原因 | 复验权限与输入摘要，独立核对输出格式、空间、标签及实际变更范围。按目标效果创建派生成果或草稿修订，分割进入第 5.5 节的提审流程 |

外部程序声明的算法信息与 Core 实测的执行主体、接收时间、资产摘要分别记录。受限 ROI 的局部输出只在核准的网格范围内应用。超范围写入、过期草稿头、空间不符及中断上传均不能推进草稿。用同一外部脚本重交同键结果，验证只产生一份修订。首期外部扩展入口仅接收结果，动态插件留待后续。

## 9. Operation Registry、Hono 5 与 CLI Anything

### 9.1 一次定义、多个入口

Core 维护一个小型 Operation Registry（不是复杂的 workflow engine）。操作定义包含输入输出 schema、描述、执行模式、读写权限、资源边界、幂等要求、版本和执行函数。UI、SDK、HTTP、CLI、Pi tools 都从此协议生成/注册适配，避免手写五套计算。

```ts
interface Operation<I, O> {
  id: string
  version: string
  description: string
  inputSchema: Schema<I>
  outputSchema: Schema<O>
  mode: 'sync' | 'job'
  permissions: string[]
  effect: 'read' | 'import' | 'derive' | 'draft-write' | 'submit-review' | 'review' | 'export' | 'project-write' | 'comment-write' | 'workspace-admin'
  execute(input: I, ctx: OperationContext): Promise<O>
}
```

`Schema`、`OperationContext` 等为项目拟定类型；不要求框架本身具有这种接口。`execute` 接收已校验输入，仍需校验语义约束、资源所有权与 expected revision。用 Hono 5 实现请求验证、认证、错误映射和事件连接；HTTP 层可以用 `defineHandler()` 与 Standard Schema，但应保证普通 Hono handler 替换时领域代码无需改动。

### 9.2 HTTP API（v1 草案）

| Endpoint | 意义 |
| --- | --- |
| `GET /v1/health` | 版本、worker 可用性（不暴露敏感路径） |
| `GET /v1/operations` | 可发现操作与 JSON Schema、权限、版本 |
| `POST /v1/uploads` | 在授权项目或目标工作空间暂存导入文件、算法输出或项目包，返回有期限的上传引用及实测摘要 |
| `POST /v1/operations/:id` | 统一执行同步或异步操作 |
| `GET /v1/artifacts` | 分页、类型、workspace 查询 |
| `GET /v1/artifacts/:id/revisions/:rev` | 固定版本元数据 |
| `GET /v1/assets/:assetId` | 授权的二进制资源；适用时 Range |
| `GET /v1/jobs/:id` / `POST /v1/jobs/:id/cancel` | 状态、结果、取消 |
| `GET /v1/events` | SSE，支持序号、断点续接或全量 re-sync |
| `GET /v1/ui/sessions` | 经授权发现已连接的 Studio 会话及可共享视图 |

统一结果：同步 `200 { ok: true, data, operationId }`，异步 `202 { ok: true, jobId, operationId }`；失败返回恰当 HTTP status 及 `{ ok: false, error: { code, message, details?, retryable, suggestions? }, operationId? }`。错误码示例：`INVALID_ARGUMENT`, `SPATIAL_MISMATCH`, `UNSUPPORTED_FORMAT`, `RESOURCE_NOT_FOUND`, `REVISION_CONFLICT`, `STALE_OBSERVATION`, `PERMISSION_DENIED`, `LIMIT_EXCEEDED`, `WORKER_FAILED`, `CANCELLED`。

持久 Job 依次经历 `queued → running → validating → succeeded`，异常可进入 `failed` 或 `cancelled`。取消与提交竞争时，Core 在同一事务中检查任务状态和目标修订。先接受取消则进入 `cancelling`，阻止发布，确认停止后转为 `cancelled`。先完成提交则返回已成功的回执。浏览器或 Pi 会话断开后，Core 继续管理任务。

写入使用工作空间、项目范围、已认证主体、操作名和幂等键联合去重。创建和导入项目时用目标工作空间作为范围。复验当前权限后，先查回执，再校验新请求的版本前提。同键同输入返回原 Job 或回执，同键不同规范化输入哈希返回 `IDEMPOTENCY_CONFLICT`。并发首次提交用唯一约束保证只有一个执行者。发布结果、更新指针、记录审核事件及完成回执共享一次数据库事务。重启后根据持久 Job、暂存清单和回执恢复。

### 9.3 Medical CLI 与 Skills

采用 CLI Anything 的命令覆盖、真实执行、帮助、JSON 输出、端到端测试及 Skill 交付思想。对于自有软件，直接基于 SDK/Operation Registry 构建 CLI；优先 TypeScript 单一工具实现，若使用 CLI Anything 生成器则只生成 wrapper 和测试，不能复制领域实现。

```sh
# Proposed CLI, not existing commands
medical serve --workspace ./research
# 以下命令由另一个终端连接上述服务。示例 ID 取自前一步的回执。
medical operations list --json
medical operations describe spatial.volume --json
medical project create --name liver-research --json
medical project use project-001
medical study import --path ./case01/dicom --json
medical segmentation import --volume vol-001@1 --path ./case01/seg.dcm --json
medical image slice --volume vol-001@1 --plane axial --index 120 --out slice.png --json
medical spatial volume --segmentation seg-001@1 --segment liver --json
medical spatial reconstruct --segmentation seg-001@1 --segment liver --json
medical draft create --from seg-001@1 --json
# 通过 CLI/SDK 或工作台提交一笔修改后，使用回执中的真实标识和修订号
medical history diff --artifact seg-001 --from 1 --to 2 --json
medical draft submit-review --draft draft-001 --candidate seg-001@2 --json
medical jobs status job-001 --json
medical project export project-001 --out ./liver-research --json
medical project import --path ./liver-research --json
```

`project use` 为当前调用环境选择项目，脚本可逐次显式传 `--project`。SDK 在创建项目客户端时绑定范围。Core 对每次请求校验项目和资源权限，并在回执中回显实际项目，多个宿主同时打开不同项目时互不切换。

CLI：stdout 仅结构化结果或文件引用，stderr 日志；稳定 exit code、`--help`、可发现 schema、明确工作空间/版本、可取消、幂等请求。输入文件仅通过授权导入目录；输出只在用户指定授权位置落盘。保留面向人的简洁输出。同步交付 `skills/medical-spatial/SKILL.md`、命令参考、权限说明、错误恢复示例、典型观察-操作闭环；Skill 只是指南，Core 仍负责权限校验。内置 Pi 不必 spawn CLI，直接 SDK/tool adapter 更高效。

**开发 Agent 与产品 Agent 分离**：在 `apps/server` 执行经锁定版本支持的 `npx @hono/cli agent-init`，利用 Hono CLI 的 routes/request/batch/snapshot/diff/benchmark 测 API；在 Studio 安装 UI SDK 的开发指导。Hono CLI 检查代码行为，不用于访问真实患者数据；开发 fixture 和生产 workspace 隔离。

### 9.4 第一方 Python SDK

面向 Jupyter、批处理和外部算法，v1.0 交付轻量 Python 客户端。`medical_spatial` 为拟定导入名。Python 与 TypeScript 客户端共用操作 ID、JSON Schema、版本协商、权限、Job、错误码和幂等回执。Python SDK 通过 HTTP 调用已授权的 Core。基础安装覆盖连接、项目、固定修订、观察、计算、任务、草稿和提审。`numpy` 可选依赖提供数组交换。SDK 与受管 Worker 分别安装和升级。

```python
# 接口草案。示例 ID 和修订号由导入或查询回执提供。
from medical_spatial import Client

with Client.connect(workspace="research") as client:
    project = client.projects.open("project-001")
    segmentation = project.segmentations.get("seg-001", revision=1)
    liver = segmentation.segment("liver")
    volume = client.spatial.volume(liver).result()
    print(volume.value, volume.unit)
    mask_zyx = liver.to_numpy()
    print(mask_zyx.shape, liver.grid.voxel_to_world)
```

多对象分割必须指定 `segmentId`。`to_numpy()` 返回按 `[z, y, x]` 索引的选定对象掩膜，`grid` 的仿射矩阵将 `[x, y, z]` 体素中心映射到 LPS 毫米。读取 ROI 时同时返回局部网格和源偏移。客户端对数组的本地修改仅在显式提交后写入草稿。

```python
# corrected_mask_zyx 由调用方产生，grid 描述其实际采样空间。
def submit_correction(segmentation, corrected_mask_zyx, grid, request_id):
    draft = segmentation.create_draft(idempotency_key=f"{request_id}/draft")
    saved = draft.apply_mask(
        segment_id="liver",
        mask=corrected_mask_zyx,
        grid=grid,
        expected_head=draft.head,
        idempotency_key=f"{request_id}/apply",
    ).result()
    return draft.submit_review(
        candidate=saved.revision,
        idempotency_key=f"{request_id}/review",
    )
```

修改按第 7 节校验对象与网格，保留其他对象和重叠区域。对需要记录算法来源的结果，使用第 8.4 节的 `algorithm.submitResult`。同一任务重试时沿用原请求标识、输入修订和预期草稿头。长任务可按 `jobId` 在新进程重连。Python 异常保留服务端的 `code`、`details` 和 `retryable`，便于 Notebook 决定重试或重新观察。

## 10. Agent Observation / Action Space

用户在第 14 层圈选区域并请求复核，随后继续读第 22 层。Agent 可以独立查看第 12–16 层和冠状面。工作台在侧栏展示当前取景、进度和依据，用户点击“定位”才跳回目标。每次观察和操作进入对应的研究运行，便于事后检查。

### 10.1 Observation API

| 操作 | 结果 | 场景 |
| --- | --- | --- |
| `workspace.inspect` | 当前资源、版本、可用操作、任务状态 | 建立上下文 |
| `project.inspect` | 授权的项目清单、入口场景、固定修订和来源 | 打开研究或恢复上下文 |
| `comment.list`, `comment.get` | 空间锚点、原始修订、讨论和候选引用 | 定位复核请求和已有处理结果 |
| `image.slice` | 指定平面/索引/窗宽窗位的图像与空间映射 | 无 UI 时主动观察 |
| `image.montage` | 有序连续切片、每 tile 的映射 | 多切片连续性检查 |
| `image.crop` | 高分辨率 ROI、裁剪范围、变换 | 局部精细标注 |
| `image.sample` | 受限点/区域的原始值、单位和统计 | 排除强度误读 |
| `segmentation.overlay` | 指定源版本的 CT + mask 图层 | 检查边界和遗漏 |
| `segmentation.inspect` | 标签、范围、体积、连通域等 | 全局量化检查 |
| `history.diff` | 体素差异、ROI、前后版本和可视证据 | 审核 |
| `viewer.snapshot` | live view state、实际渲染图及映射 | 与人协同 |
| `observation.bundle` | 多个有共同空间基线的切面、局部图、统计与可用性清单 | 一次请求取得复核所需的多项证据 |
| `run.inspect`, `run.steps` | 指定运行的状态、事件序号、证据和操作回执 | 断线恢复、审核与回放 |
| `mesh.render` | 指定相机的网格图（P1 可 headless） | 三维观察 |

P0 首先实现 headless axial/coronal/sagittal slice、crop、montage、overlay 和结构化 inspect。交互式 snapshot 来自已连接的浏览器；无 GUI 时不应谎称存在 live viewport。可选 headless 3D 渲染要先验证 offscreen VTK 环境，不能阻塞 P0。图像通过 asset ref 或经过安全限制的模型适配器提供，不把未经授权的原始病例自动外发。

```ts
type SliceObservation = {
  observationId: string
  volume: ArtifactRef
  segmentation?: ArtifactRef
  image: AssetRef
  widthPx: number
  heightPx: number
  pixelConvention: 'zero-based pixel center'
  // Maps displayed pixel centers [u,v] on this plane into patient LPS mm
  originLPS: Vec3
  stepULPS: Vec3
  stepVLPS: Vec3
  windowWidth?: number
  windowLevel?: number
  frameId: string
  sourceViewportRevision?: number
  redaction?: { applied: boolean; policyVersion: string }
}
```

裁剪、缩放、翻转、旋转、montage tile 均需更新映射，模型所见 image 如果又被 provider 下采样，adapter 需记录实际尺寸变化及对应关系。3D screenshot 的屏幕点并非唯一世界坐标：需要深度或拾取射线及命中几何；禁止把 2D 点直接猜成 3D 位置。优先通过 slice/crop 和结构化空间坐标标注。

#### 独立观察与共享观察

默认由 Core 在固定 `volume`、`segmentation` 和 `frameId` 上生成独立观察。Agent 的窗宽、切面、放大倍率和选区归本次运行所有。主视口保留用户的切片、相机、焦点和未提交笔划。使用相同修订的多次观察可以复用缓存。

| 用户动作 | 视图行为 | 退出条件 |
| --- | --- | --- |
| 分享当前视图 | 采集一次指定视口的取景、图层、显示参数、`viewportRevision` 及空间映射，按授权交付 | 本次采集完成即结束。后续视图变化不自动发送 |
| 定位到此处 | 按指定证据的锚点打开一次，可返回原视图 | 正在画笔操作时延后，固定修订已过期则先提示查看历史 |
| 跟随助手 | 保存用户原取景，按会话授权跟随已完成的观察。仅联动选定视口，显示“正在跟随”和“返回原视图” | 用户手动滚动、拖动或绘制即接管。切换项目、授权过期、停止或断线时解绑，迟到事件失效 |

共享画面与修改权限分别授予。`viewer.snapshot` 从影像渲染层取图，排除活动条、虚拟光标和悬浮提示。缺少会话时可继续独立观察。模型接收影像仍依第 13 节校验权限和目的地。

#### 多尺度观察

| 阶段 | 交付证据 | 使用规则 |
| --- | --- | --- |
| Overview 概览 | 体数据方向、物理覆盖范围、分割包围盒和抽样缩略图 | 用于选择区域，标注抽样间隔和降采样倍率 |
| Montage 连续切片 | 有序相邻层、索引、方向、每格到 LPS 的映射和缺帧标志 | 核对跨层连续性，缺失位置显式留空 |
| ROI 局部细看 | 原始分辨率裁剪、正交切面、局部强度值和授权范围 | 编辑依据须具备可验证的源修订、网格与实际像素映射 |
| Verification 复核 | 固定基线和候选的同位置叠加、增删掩膜、体积差、越界计数及校验报告 | 任何修改在提审前自动复核。回到同一锚点时复用一致的窗宽窗位和视角 |

已有精确锚点时可直接请求局部证据。每次按原子步骤累计像素、帧数、字节和计算预算。预算不足时返回缺项与可缩小的范围，禁止将未观察区域算作已核查。

### 10.2 Action API

| 类别 | 典型操作 | 权限/效果 |
| --- | --- | --- |
| View | `setLayout`, `setWindowLevel`, `gotoSlice`, `focus`, `setOpacity` | 默认作用于独立观察。控制用户视口须验证当前共享范围 |
| Annotation | `createPoint`, `createContour`, `paint`, `erase`, `applyPatch` | 仅候选草稿，目标版本、空间约束 |
| Computational | `components`, `union`, `subtract`, `measure`, `reconstruct`, `splitByPlane` | 派生结果或草稿，参数验证 |
| Lifecycle | `draft.create`, `draft.submitReview`, `history.diff`, `history.restore` | 恢复写入草稿，提交审核绑定候选 |
| Project | `project.create`, `project.export`, `project.import` | 项目创建、导出及目标工作空间导入分别授权 |
| Workspace | `workspace.backup`, `workspace.restore` | 由工作空间管理员执行，恢复时验证目标目录与独占权 |
| Collaboration | `comment.create`, `comment.send`, `comment.reply` | 记录空间问题，投递到指定会话，回复可关联候选及差异 |
| External | `algorithm.submitResult` | 按注册的输出类型校验，派生成果和草稿写入分别授权 |
| Research | `run.start`, `run.stop`, `run.replay`, `research.executePython` | 回放只读，执行代码单独授权，停止后确认在途任务状态 |
| Review | `review.approve`, `review.reject` | 仅人工审核者，绑定请求、候选、摘要及基线，排除在 Agent 工具集之外 |
| Export | `export.nifti`, `export.seg`, `export.mesh` | 显式授权、限制路径及敏感数据 |

所有人类 UI 操作均有语义对应：持久化医学动作必须有公开、受控的程序化接口；仅 UI 的视图行为应有 UI Action。不是要求每个 pointermove 都成为 HTTP endpoint，也不是给 Agent 任意 JS 执行权。对重要动作提供可发现参数、返回资源版本、失败原因和重试提示。Agent 可批处理轮廓、受限区域编辑、布尔计算，无需低效率模拟刷子。

### 10.3 空间评论与双向协作

研究人员在轴位圈出肝脏边缘，留下“检查这段边界是否漏标”。Core 将问题固定到当时的 CT、分割、分割对象和物理区域。用户变更窗宽、翻转视图、切换病例或迁移项目后仍可打开原位置。宿主通过评论引用关联 Agent 会话。投递机制参考 [Open Artifacts 评论唤醒](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/docs/integrating/wake.zh-CN.md#L13)和 [ClinMesh 会话处理](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/src/modules/agent-runtime/application/agent-session-service.ts#L4016)。

| 用户动作 | 操作与授权范围 | 可观察结果 |
| --- | --- | --- |
| 留下评论 | `comment.create` 只保存项目内的空间讨论 | 零会话投递、零模型调用、零掩膜修改 |
| 询问 Agent | 显式 `comment.send(intent=ask)`，允许观察和回复 | 可读授权影像并给出结论，草稿写入请求被拒绝 |
| 请求修改 | 显式 `comment.send(intent=edit)`，固定对象、修订和允许写入的 ROI | 可说明无需修改，或创建有界候选并提审，批准权始终属于人 |

授权取宿主、项目、任务三者允许范围的交集。询问后希望修改时，由用户发起新的修改请求。Core 按任务类型复验每次操作，评论文字本身不能扩大权限。

```ts
type SpatialAnchor =
  | { kind: 'point'; pointLPS: Vec3 }
  | { kind: 'sliceROI'; polygonLPS: Vec3[]; normalLPS: Vec3 }

type SpatialComment = {
  schemaVersion: 1
  projectId: string
  commentId: string
  volume: ArtifactRef
  target: ArtifactRef
  segmentId?: string
  frameId: string
  anchor: SpatialAnchor
  message: string
  authorId: string // Core 根据会话身份填入
}
```

| 环节 | 行为与失败处理 |
| --- | --- |
| 定位 | 用第 10.1 节的像素中心映射转为 LPS 毫米。检查体影像和目标的参考系、边界、对象归属。切面多边形至少有三个不共线的点，校验共面和单位法向量。旧视口映射失效时要求重新选区 |
| 投递 | 保存评论与投递分别记录。原会话关闭时保留未送达状态，允许恢复原会话或由用户另选接收会话。改派前核对原回执，已受理的任务返回原进度。未受理时在同一投递 ID 下原子切换接收者，旧会话不能再认领。重连先复验项目权限并查回执 |
| 观察与编辑 | Agent 按固定修订读取 ROI 和相邻切片，回复观察结论或从该修订开稿。锚点表达关注位置，写入范围由 Core 另行授权并检查实际改动。目标已过期时展示历史上下文，写入前重新确认基线 |
| 返回原位 | `comment.reply` 绑定原评论、候选修订和审核请求。用户按锚点复位，切换原始与候选叠加层，核对差异和体积后裁决。纯文字回复也可完整保留。评论状态与医学审核状态分别展示 |

### 10.4 Alpha 2 验收场景

```mermaid
sequenceDiagram
  actor U as Human reviewer
  participant A as Pi / external Agent
  participant O as Observation tools
  participant C as Core operations
  participant W as Spatial worker
  U->>C: Save spatial comment on pinned revision and ROI
  U->>C: Request edit for selected segment and authorized ROI
  C-->>A: Deliver authorized comment reference
  A->>O: Inspect pinned case + mask revision
  O-->>A: Metadata, slices, montage, transforms
  A->>O: Inspect suspicious ROI at higher resolution
  A->>C: Create draft from revision r
  A->>C: Apply bounded contour/patch with expected head
  C->>W: Validate and execute on immutable source
  W-->>C: Candidate + difference manifest
  C-->>A: New draft revision + operation receipt
  A->>O: Reinspect candidate overlay and metrics
  A->>C: Submit draft and reply with review reference
  C-->>U: Restore anchor, show diff, checks and provenance
  U->>C: Approve or reject (bound to exact revision)
```

模型主动选择观察位置、推理修改方式、发起候选编辑；独立几何校验检查空间、范围、连通、体积及完整性；专家判断医学合理性。阈值或体积变化不是诊断证明，不得以同一 Agent 自称正确替代审核。对于无参考标签病例，仅能给出规则检查与人工复核，不能声称有独立真值。用户可以随时停止 Agent，已完成候选保留，原始/批准资源不被覆盖。

### 10.5 原子操作与复合观察

`observation.bundle` 用一次请求收集多项只读证据。请求给出固定修订、`frameId`、锚点、希望取得的切面和像素预算。按需组合 `segmentation.inspect`、`image.montage`、`image.crop`、`segmentation.overlay` 和 `history.diff`。例如对第 14 层的评论，一次取得第 12–16 层拼图、穿过锚点的三正交切面和对象统计。

1. 入口固定共同修订，按子操作校验权限、预测像素与字节开销。可并行读取相互独立的切面，复用相同数据块。对相同授权范围的等价请求按输入摘要去重。
2. 为每项返回 `stepId`、操作版本、状态、耗时、证据引用和映射。结果按请求次序排列。部分失败返回 `partial`，列出缺项及可重试原因，按原修订补取缺项。复合操作失败时保留已经成功的证据。
3. 所有写入独立调用并取得回执。修改后自动触发针对基线与候选的复核组合。缺少变更范围、空间映射、完整性或越界核验中的任何必要项，提审操作返回缺项，界面提供“补齐复核”。

### 10.6 可选 Python 研究计算

普通任务优先调用登记的确定性算子。Agent 可以在获准的研究项目中起草 Python 代码，通过宿主的隔离执行器提交一次计算。独立程序使用第 8.4 节的外部算法入口。两条路径的医学结果都由 Core 校验。

| 时点 | 用户可见内容 | 执行边界 |
| --- | --- | --- |
| 请求 | “允许本次计算”卡片显示目的、完整代码、输入修订和 ROI、环境、资源上限及预期输出 | 授权绑定代码摘要、环境锁摘要、输入范围、预算和运行 ID。任何一项变化需重新授权 |
| 执行 | 显示已用时间、真实进度和停止入口 | `uv` 准备锁定环境。独立隔离执行器只读挂载获准输入，写入临时输出目录，禁用网络和动态依赖安装。限定 CPU、内存、耗时和输出量。隔离能力不可用时仅允许查看或导出代码草稿 |
| 回收 | 展示退出状态、输出清单、变更体素与验证报告 | 受限适配器使用 Python SDK 取数和回传，模型代码仅持有任务数据。Core 验证哈希、空间、ROI 和基线，按任务权限接收统计结果或草稿。超时、取消或越界则终止执行并回收临时输出 |

允许计算仅授权一次执行。需要医学认可时另建审核请求。询问任务保留只读范围。项目导入、证据回放和会话恢复都不得自动重新执行脚本。

### 10.7 研究运行与回放

Core 为每次研究任务分配 `runId`，绑定项目、发起人、任务范围、起点修订与可选评论。一个运行可跨多个 Job 和会话重连。研究证据由 Core 持有，助手对话及模型凭据由宿主管理。[架构决策](adr/0006-research-run.md)

| 记录 | 可复查内容 |
| --- | --- |
| 观察 | 实际交付给模型的图像或可验证的无损重建配方、像素尺寸、空间映射、窗宽窗位、抽样与缺帧信息。对无法精确重建的图像保留实际资产和摘要 |
| 操作 | `stepId`、父步骤、操作版本、参数、输入与输出摘要、算法或脚本、环境锁、Job、回执、耗时和失败信息 |
| 结果 | 固定候选、变更范围、独立校验、审核请求及后续人工裁决。无修改、停止、失败也形成记录 |

运行事件按 `(runId, sequence)` 有序追加。断线后按事件序号续接，发现缺口先取快照再补齐；同一事件只渲染一次。运行状态、工具授权状态和医学审核状态分别维护。运行可已完成且仍有待审候选。归档后新裁决追加关联事件并生成新的清单修订，原记录可追溯。

**回看**　逐步显示当时交付的证据和结果，只读加载固定修订。取不到证据时显示缺失原因，禁止用最新影像悄悄替换。**复算**　用户另行发起新运行，记录来源 `runId`，复验当前权限、算法版本及环境；确定性结果按哈希或声明的数值容差核对。再次调用模型是一次新实验。

## 11. 第一方 Web 工作台 Medical Spatial Studio

### 11.1 UI 架构

技术：React（选择与 UI SDK 兼容的稳定版本）、TypeScript、Vite、TanStack Router、shadcn/UI SDK base、Tailwind。优先 UI SDK 自带行为及简单 external store；是否需要 Zustand/TanStack Query 取决于实际应用状态和服务缓存复杂度，不同时维护重复状态。Canvas 由 Cornerstone 管理，不能让 UI SDK 重写专业医学 pointer interaction。

```sh
# Bootstrap in a clean workspace; confirm the actual flags before freezing lockfile.
pnpm dlx shadcn@4.24.0 init --base ui-sdk --template vite
# Use the validated newer patch release if required; this is an initial spike command.
```

UI SDK 组件 Agent Bridge 包装在 `studio/ui-bridge`；不把其内部行为类型泄漏进 Core。普通组件使用 shadcn 生成的 UI SDK primitives；解剖树、工具栏、分栏、标注列表、资源浏览器等医学组件按需组合 behaviors。医学 viewport 注册自有语义 Action 和 snapshot，访问权限必须限定当前 session、workspace 和可见资源。若 UI session 断线，返回 `UI_SESSION_UNAVAILABLE`，对 headless 算子不产生影响。

### 11.2 工作台设计

**下一阶段设计**　Studio 普通启动进入研究首页，用户选择案例、打开项目或点击「继续研究」后进入影像工作台。影像工作台支持自由切换工具和按步骤开展专科研究。每项新增功能先核对已有能力、研究任务与验收方法。参见[案例库与启动体验](case-library.md)、[研究模块决策](adr/0008-study-modules.md)和[功能评估与接入指南](feature-development.md)。

外层采用 ClinMesh 内置主题第二项“静雅暖陶” `warm-atelier` 的默认 `clay` 配色，支持浅色与深色。导航栏可收起，进入阅片时默认收起。主影像和差异图例保持中性深色背景。跨检查切换时显式展示项目、检查和修订，避免同一个示例在不同项目的草稿相互影响。[ClinMesh 主题定义](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/packages/ui/src/appearance/built-in-themes.ts#L212) · [原型走查与验证记录](https://github.com/CaiZongyuan/medical-spatial/issues/1)

| 入口 | 用户任务 | 到达位置 |
| --- | --- | --- |
| 研究首页 | 选择案例、新建项目、导入项目包、从最近检查继续 | 项目详情或影像工作台 |
| 影像库 | 按项目或检查查询，查看切片数、间距、版本和当前状态 | 指定项目内的检查，保留草稿和撤销历史 |
| 审核队列 | 找到待审核候选，直接核对受影响区域 | 第一处变化所在层，默认单层彩色叠加 |
| 研究记录 | 查阅历史动作、定位证据和审核结论 | 原检查及对应修订的观察位置 |

常规阅片使用多平面联动与三维参考视图。进入画笔或擦除时切换到带连续切片带的单层精修，保留当前层、图层和草稿。两种模式可随时切换。提交审核后在单层视图上用青色、橙色、黄色分别显示新增、移除与保留，并列出增删计数、体积差和有变化的层。支持暂看基线、逐处定位和同步并排比较。暂时返回阅片时保留待审候选，批准或拒绝后更新队列与记录。助手生成候选时只更新任务状态，由用户打开差异。

```text
+--------------------------------------------------------------------+
| Project / Study   [Open] [Import] [Layout] [Tools] [Save] [Export]  |
+---------------+---------------------------------+------------------+
| Resources     | Tabs: Study / Annotation / 3D   | Inspector / Agent|
|  Study        | +------------+---------------+  | Model / session  |
|  CT volume    | | Axial      | Coronal       |  | Active tools     |
|  Segmentation | +------------+---------------+  | Running jobs     |
|    liver      | | Sagittal   | Anatomy       |  | Candidate diff   |
|    lesion     | +------------+---------------+  | Review / Reject  |
|  Mesh         | Linked crosshair, W/L, tools    | Prompt / Stop    |
+---------------+---------------------------------+------------------+
| History / Job timeline / Validation results / Source revisions      |
+--------------------------------------------------------------------+
```

浏览器直接打开工作空间，默认案例提供肝脏、病灶及可用血管标签的初始布局。P0 提供阅片、分割编辑、三维表面、测量与平面切割。工具栏区分“保存草稿”“提交审核”和“批准”，同时标明当前修订、认可版本及未保存状态。无模型时可完成全部确定性任务。启用助手后，侧栏显示当前检查、工具、权限请求和候选差异，支持停止运行和重新观察。

### 11.3 完整编辑器嵌入

Studio 提供独立页面和 iframe 两种打开方式，共用编辑界面及操作注册表。宿主需要自定义工具栏时可直接使用第 6 节的浏览器引擎。嵌入入口使用项目、固定修订和可选的 `commentId` 定位内容，服务按当前身份解析这些引用。

1. 宿主和编辑器校验允许的来源、消息来源窗口与协议版本。`ready` 后为本次挂载建立独立的 `sessionId`，宿主发送 `open` 或 `focusComment`。用户授权由服务端复验。
2. 编辑器依次通知 `frameShown`、`dirtyChanged` 和 `revisionCommitted`。提交事件携带项目、固定修订及 Core 回执 ID。`commentCreated` 供宿主更新界面，实际投递走第 10.3 节的授权通道。
3. 关闭前宿主可查询未保存状态。切换挂载时释放旧视图、监听器和订阅。测试跨来源消息、过期授权、旧会话迟到回调、重复挂载与只读打开。仅获只读权限时 Core 拒绝写入。

### 11.4 助手活动反馈与审核体验

参照 ClinMesh 的 Agent Presence、活动轨迹、等待行和原位审批卡。影像工作台将进度与视图控制放在画布外。工作台显示用户当前层，助手侧栏显示独立观察的目标层。用户可以一眼看出两者是否同步。[ClinMesh 活动层](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/web/src/shell/agent-presence-overlay.tsx#L41) · [等待行](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/web/src/features/assistant/assistant-waiting-line.tsx#L94) · [审批卡](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/web/src/features/assistant/assistant-turn-components.tsx#L282)

| 活动 | 用户看到的反馈 | 可执行动作 |
| --- | --- | --- |
| 观察 `perceive` | 侧栏出现连续切片缩略图，当前层细框点亮。示例文案“正在查看第 12–16 层，已读取 3/5” | 查看单帧、跟随或继续独立阅片 |
| 定位 `navigate` | 用户选择定位后，视口边缘短暂高亮，锚点使用四角线框。标注取景来源和层号 | 返回原视图。手动操作立即接管 |
| 起草 `draft` | 对象树出现“候选”标记，卡片展示对象、范围和基线。待保存与已收到回执分开显示 | 查看临时结果、停止 |
| 计算 `compute` | 单行展示任务和阶段，有可靠总量时显示进度条与计数，否则显示经过时间 | 展开最近六步、进入完整记录、停止运行 |
| 核验 `verify` | 同窗同位置切换原始、候选、差异。新增与移除分别使用青色实线和橙色虚线，并有文字图例 | 逐处定位改动，查看体积差、越界计数及失败项 |
| 待确认 `approval` | 静态卡片分清“允许本次计算”和“审核候选修订”。审核卡展示基线、候选、证据和操作者 | 先查看差异，再批准或拒绝。过期时替换为“重新比较” |
| 撤销 `revert` | 指出恢复来源和新草稿修订，收起旧提示 | 打开恢复前后对照 |

**反馈时序**　取运行事件、Job 进度、已显示帧和审核回执为依据。合并高频重复消息，阶段变化即时显示，超过 3 秒显示耗时，15 秒后给出当前步骤和停止入口。待审卡优先于一般进度。等待人工处理时停止循环动画。点击停止后显示“正在停止”，在途 Job 确认结束后显示已保存的成果与终止原因。断线显示“正在重连”，先恢复状态再开放操作。

**视觉边界**　独立观察仅在助手缩略图中显示扫描反馈。主影像上的锚点、轮廓和差异层由用户主动打开，可一键隐藏。动效只作用于边缘或工具控件，禁止遮盖影像、方向标记和标尺。虚拟光标仅定位界面控件。反馈层不截获指针、不改变医学像素、不进入观察证据及导出。影像锚点由世界坐标投影，视图不匹配时显示“前往目标层”。

**可访问性**　跟随系统减少动效设置，提供独立的动效开关。关掉动效后保留文字、状态符号、差异纹理、进度和停止按钮。阶段变化用 `role=status` 温和播报。新事件不抢键盘焦点。面板收起时仍可见当前阶段、待审数和停止入口。共享 Agent SDK 提供通用状态条、审批卡与事件归组，影像侧负责空间投影、缩略图和差异核对。

## 12. Web 交付与 ClinMesh 的 Pi 能力复用

### 12.1 宿主与运行时接入

ClinMesh 当前锁定 `@earendil-works/pi-durable@1.7.0`。持久会话、压缩、授权恢复、模型发现和思考强度分布在服务端模块、共享契约和界面中。其 `agent-runtime` 依赖身份、医院目录、门诊、住院和仿真模块。复用单位需要落实到具体模块及测试。[依赖](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/package.json#L52) · [模块依赖](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/src/modules/agent-runtime/module.ts#L24)

| 能力 | ClinMesh 中的复用点 | 影像侧职责与验证 |
| --- | --- | --- |
| 持久会话、上下文与压缩 | `AgentSessionService`、`agent-context-snapshots.ts`、会话 context、compact 和 SSE | 注入授权的检查、资源修订、选区与任务回执。压缩、刷新或重连后重取当前作用域，失效观察必须重新采集 |
| 模型发现 | `providers/catalog`、`LocalCliProviderStore`、`ClinMeshProviderRegistry` | 复用现有目录和配置来源，切换模型时校验图像与工具能力。按实际推理目的地校验影像外发授权 |
| 思考强度 | `agent-sessions.ts`、`assistant-model-picker.tsx`、`assistant-thinking-picker.tsx` | 按当前模型能力展示档位。更换模型时沿用已有回退逻辑，验证实际提交的 `thinkingLevel` |
| 工具等待与恢复 | `defineTool`、Pi Durable 等待信号、重启重绑和重试处理 | 先查询 Core 回执，授权过期则等待用户恢复。允许一次工具调用和批准一份医学修订分别记录 |

在 ClinMesh 内嵌时，由现有会话服务挂载影像工具，沿用宿主模型、身份和上下文。工具把当前授权映射到 Medical SDK，返回固定修订、观察引用或 Job 回执。ClinMesh 锁定 Hono 4.13.3，影像服务拟用 Hono 5。两端以 SDK 和数据契约对接，路由与数据库适配各自留在宿主。[依赖目录](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/pnpm-workspace.yaml#L38) · [会话服务](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/src/modules/agent-runtime/application/agent-session-service.ts#L2059)

独立 Studio 先验证脱离 ClinMesh 的工作流。助手集成优先提取上表中可共享的实现与测试，由 Web 宿主提供存储、身份、工具和模型配置。共享代码的发布归属待定。两端以 ClinMesh 锁定的 Pi 版本建立回归基线，覆盖目录发现、能力回退、压缩、断线续接和工具重放。[宿主接口](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/src/modules/agent-runtime/http/routes.ts#L320) · [上下文快照](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/src/modules/agent-runtime/domain/agent-context-snapshots.ts) · [思考档位](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/web/src/features/assistant/assistant-thinking-picker.tsx#L141)

**共享 Agent SDK 的提取顺序**　先用 ClinMesh 现有实现和测试记录上表的行为，再用 Web 工作台的影像场景验证共同接口。M5 将已验证的通用逻辑提取为共享 Agent SDK，运行时和可选 UI 组件分别引入。ClinMesh 注入 HIS 身份和业务工具，Studio 注入项目授权、空间评论和 Medical SDK。共享层负责会话、模型目录、思考档位、上下文及授权等待。Core 的计算与编辑路径独立发布。

两端对同一份公共接口跑契约测试，至少覆盖一次模型切换、上下文压缩、工具等待、进程重启和重复投递。共享 Agent SDK 管理对话，Medical SDK 调用影像服务。下方是宿主侧会话适配草案。

```ts
interface AgentRuntimeAdapter {
  createSession(context: WorkspaceContext): Promise<string>
  submit(sessionId: string, message: string): Promise<string>
  subscribe(sessionId: string, listener: (event: AgentEvent) => void): () => void
  stop(sessionId: string): Promise<void>
  resolveToolPermission(requestId: string, decision: 'allow' | 'deny'): Promise<void>
}
```

Pi extension 注册 Medical SDK 的可授权工具、Observation tools 和 UI actions；使用前后 hook 做预算、追踪及审批等待。只为需要操作当前客户端的任务注册 live UI 工具；默认读取当前授权 workspace，不注册任意 bash、全盘读取或网络上传能力。工具长任务提交 Core Job 后返回 `jobId` 并等待/查询，Pi 重启后通过稳定 operation key 获取既有结果；副作用操作即使标为 replay-safe，也必须由 Core 保证幂等。审批信号绑定精确命令、目标版本和授权身份，唤醒后重验权限。Agent 会话存储与 Core 分离；避免双写同一 SQLite 库造成事务边界冲突。

内置 Agent 支持用户选用模型服务（需确认 provider 具有图像输入与工具能力），模型本身不属于 Core。初期使用 faux provider 验证任务恢复及工具调用，再使用用户授权的多模态模型对公开 fixture 进行观察/标注研究。首期不需要 multi-agent；独立 Verifier 由确定性检查及人审承担，后续再根据证据增加独立审查 Agent。每次 run 限制 turns、token、时间、观察像素数、可编辑区域、磁盘与网络使用；遇不确定影像或重复失败要求人类介入。

### 12.2 本地 Web 启动与离线使用

| 启动方式（命令草案） | 启动内容 | 验收 |
| --- | --- | --- |
| `medical serve --workspace ./research` | Core API 和受管 Worker | 仅安装服务及计算依赖，CLI 能导入、编辑、计算、查询任务和审核记录 |
| `medical serve --workspace ./research --web` | 在同一服务入口挂载 Studio 的本地静态资源 | 浏览器访问本机地址，离线打开随附案例。刷新并恢复上次保存的修订，CLI 能同时读取 |
| 开发模式 | Vite 热更新，代理至已启动的 Core | API、二进制资源和 SSE 与发布模式使用相同契约 |

`medical serve` 按第 4.2 节发现或启动服务。对已打开的工作空间再次执行时返回兼容的服务入口。若现有进程只提供 API，`--web` 可由同源 Web 入口代理至已有服务。每个宿主单独获取项目授权，服务地址仅用于连接发现。

启动说明列出 Node、Python、原生库和浏览器的实测版本，提供依赖准备、工作空间初始化、健康检查与升级恢复步骤。离线验收从已备齐依赖、静态资源、解码器及案例包的环境开始，断开外网后重启服务，首次打开浏览器并完成 Alpha 1。记录 Worker 缺失、WebGL 不可用和资源加载失败时的可操作错误。启用助手时再加载宿主适配器及其路由。

Web 默认同源访问。服务验证会话、Host 和 Origin，CLI 使用独立授权。浏览器选择的文件以二进制流进入暂存区，校验后取得受限导入引用。CLI 可从授权目录导入。二者调用同一导入操作，下载通过授权资源引用读取。刷新页面后先查询任务和草稿状态，再从对应事件序号恢复订阅，保证超时提交可追查。

## 13. 数据安全、治理与验证

| 能力 | Human operator | Agent 默认 | Core/Worker |
| --- | --- | --- | --- |
| 读当前授权 workspace | 允许 | 允许受限读取 | 强制检查资源访问 |
| 工作空间备份和恢复 | 工作空间管理员 | 无此权限 | 独占检查、快照与校验、恢复后重新授权 |
| 修改个人视图 | 允许 | 经 UI session 授权 | 不改医学资源 |
| 创建候选 Mask | 允许 | 仅 draft/ROI 配额内 | CAS、schema、空间验证 |
| 跨项目导入导出 | 按源和目标分别授权 | 默认关闭 | 验证所有引用和资产的访问范围，按接收方重新授权 |
| 空间评论与回复 | 选择留言、询问或请求修改 | 按投递任务限定，询问只可观察和回复 | 分别验证读、投递、观察和编辑权限 |
| 共享观察 | 可分享一次或允许跟随 | 默认独立取景 | 逐视口验证会话和共享范围，用户操作立即接管 |
| Python 研究计算 | 核对代码、输入和预算后逐次授权 | 可起草，获准后在隔离环境执行一次 | 固定脚本与环境摘要，验证输出后按原任务权限接收 |
| 研究运行回看 | 在项目授权内只读查看 | 可读取本次任务授权的证据 | 复验每项资产权限，复算需要新运行和当前授权 |
| 外部算法结果 | 按权限提交 | 授权范围内提交 | 校验输入和输出，按派生或草稿权限发布 |
| 批准/拒绝候选修订 | 授权的人工审核者 | 无此权限 | 复验候选、摘要、基线及审核记录 |
| 导出及外发 | 明确选择/权限 | 默认禁用外发 | 验证目的地、权限、审计 |
| 原始文件删除、任意 Shell | 专门管理员流程 | 禁止默认提供 | 不暴露通用任意文件接口 |

真实敏感病例使用前应完成授权、脱敏、数据分类、保留与删除策略及适用合规评估。DICOM header 和 burned-in text 都可能包含敏感信息，截图裁剪或移除少数 tag 不等同于充分脱敏。云端模型默认不接收真实患者数据；需要明确授权、provider 政策确认和可审计的数据外发。日志避免完整 DICOM、图像、prompt、token/key、敏感路径；只记 resource id、operation id、耗时、错误码。Agent 工具面对 DICOM metadata、外部文档等不可信文本时不得将其当作系统指令。上传文件需做类型、尺寸、压缩炸弹、路径穿越、恶意 parser 输入检测；Worker 限权执行。

独立 Verifier 的检查包括几何不变量、输入/输出哈希、mask 语义、边界、体积守恒及计算对照。将非临床研究用途、候选状态、审核结论显示在导出和界面；不得将模型置信度视为安全结论。若以后产品进入临床诊断或手术决策，需另立临床验证、质量体系及法规路径。本 Spec 不做医疗合规认证结论。

## 14. 工程结构与依赖纪律

```text
medical-spatial/
  apps/
    server/                  # Hono 5 adapter and runtime composition
    studio/                  # Web 工作台、静态构建与 UI Bridge
  packages/
    contracts/               # Shared runtime schemas, IDs, spatial primitives
    core/                    # 项目包、修订、空间评论、操作、任务、研究运行和审核
    imaging/                 # Browser Cornerstone adapter, controller, loader
    annotation/              # Interaction controller, command and patch protocol
    spatial/                 # Operation specs, worker client, result validation
    sdk/                     # TypeScript 客户端与操作发现
    sdk-python/              # Python 客户端，独立 pyproject.toml、uv.lock、测试
    cli/                     # CLI Anything-style commands, SKILL generation
  engine/
    spatial/                 # Python Worker，独立 pyproject.toml、uv.lock、算子及测试
  integrations/
    pi-durable/              # Studio 对接共享 Agent SDK 并注入影像工具
    research-python/         # 可选研究执行器适配器，与受管医学 Worker 分开
    host-example/            # 原生浏览器 SDK 和完整编辑器 iframe 的独立接入示例
  skills/medical-spatial/
  fixtures/                  # 公开案例清单、来源、校验值与构建步骤
  benchmarks/
  docs/adr/
  AGENTS.md
```

目录表示逻辑边界，实际发布粒度由独立使用场景决定。推荐 pnpm workspace 与 TypeScript project references。Core、contracts 与 TypeScript SDK 可在纯 Node 环境运行。影像交互包只依赖浏览器、影像库与公开契约，宿主注入数据源。Pi 仅由宿主适配器加载。CI 检查依赖方向，分别验证服务、嵌入包和 Web 构建。SQLite 驱动按锁定的 Node 版本验证事务、迁移、并发和恢复行为。

Coding Agent 规范要求 AGENTS.md 说明目录职责、坐标规则、操作入口、案例获取、测试命令和隐私约束。开发 CLI、schema、SDK 同步更新，API/CLI JSON 输出有契约测试。所有医学算子须有数值定义、错误处理、测试与 provenance。关键架构决策 ADR 记录背景、取舍、后果、验证及演进方式。新增外部参考仓库按需克隆到 `./.references/`，以远端地址和提交号记录查阅版本。构建与测试使用声明的包和数据清单，支持在没有参考仓库的机器上运行。 参见[参考源码与 Agent 接入](feature-development.md#agent-接入与参考源码)。

### 14.1 用 uv 管理 Python SDK 与 Worker

`packages/sdk-python` 和 `engine/spatial` 分别维护 `pyproject.toml`、`uv.lock` 和本地虚拟环境。两份锁文件入库。SDK 的基础安装只声明客户端运行依赖，数组能力通过 `numpy` extra 提供。Worker 单独锁定 NumPy、SimpleITK、VTK 和 Zstd 解码依赖。两端共用 `packages/contracts` 导出的协议测试样本。版本兼容性按发布的 schema 验证。

工程建立后从仓库根目录执行以下命令。首次建锁或有意更新依赖时在对应目录执行 `uv lock`，CI 通过 `--locked` 检查声明与锁文件一致。两个项目均在 `dev` 依赖组配置 pytest。

```sh
uv sync --directory packages/sdk-python --locked --extra numpy
uv run --directory packages/sdk-python --locked --extra numpy pytest
uv build --directory packages/sdk-python --sdist --wheel

uv sync --directory engine/spatial --locked
uv run --directory engine/spatial --locked pytest
```

发布验证从新环境安装打出的 wheel，先测基础安装可连接 Core、查询项目和调用算子，再启用 NumPy 验证数组顺序、空间和往返。CI 记录实际 Python、uv 和构建后端版本，确认客户端环境可以独立于 Worker 运行。SDK 的消费者按自己的项目解析兼容依赖。示例中的包名待发布前确定。

## 15. 实施路线与发布验收

### M0 原始病例与跨运行时空间验证

先按第 16.1 节选例。用同一份原始 CT 和多帧 BINARY SEG 验证解码、标签、三正交 MPR、叠加和 VTK 表面。用 SimpleITK、NumPy、Cornerstone 及 Slicer 核对空间、方向、标志点与每个对象的体素数。保留版本、校验清单、测试日志、GPU 释放结果与最小可运行示例。

退出条件为原始输入可重复取得、已确认实际编码，且跨运行时空间对照通过。候选病例若使用首批范围外的编码，记录原因并另选合适病例。并行可验证 Hono 5、Node、Standard Schema、Hono CLI 请求一致性和 React + shadcn UI SDK 组件生成。记录实际使用的版本和兼容性矩阵。

### M1 独立 Core 导入与恢复

先打通本地服务发现、单写入方、`project.create`、`project.inspect`、`study import`、`segmentation import`、`workspace.inspect` 和 `image.slice`。完成 DICOM CT、BINARY SEG 和 NIfTI 的校验与入库，接通 SQLite、文件暂存、Worker、操作注册、HTTP、TypeScript SDK 和 CLI。用内置算子验证第 8.4 节的输入、空间和输出契约。通过最小宿主打开同一修订。

验收要求在无模型、无 Studio 进程下离线导入与重启，核对文件哈希、几何、标签和固定引用。源 CT 不匹配、早退或磁盘满时，失败的操作没有可见的残缺资源。此前已提交的 CT 仍可读取。

### M2 可嵌入编辑器与最小 Web 工作台

先用 SDK 在独立草稿完成一次编辑和撤销，再由最小浏览器宿主及 Studio 接入。交付三正交 MPR、十字线、窗宽窗位、叠加、对象管理、画笔、擦除、基础轮廓、局部补丁、草稿和撤销重做。接通无界面的切片、裁剪和叠加观察。将同一笔修改分别从 UI 和 SDK 提交到同一基线的两份草稿，对比体素结果。切换检查测试取消与释放，双客户端测试过期写入，重启后逐体素核对。

### M3 三维重建与测量 · Alpha 1

为 Worker 增加进度、取消、故障恢复与结果验证。首先交付 `volume`、`reconstruct`、三维选择与透明度、测量 Inspector、历史结果标记。最小宿主和 Studio 同时消费公开操作。交付默认案例的可复现构建方法，在最小宿主中复跑第 16.3 节的基础和常规档，记录后台重建对编辑响应的影响。

**Alpha 1 通过条件**　在默认案例中修正一处掩膜并重建表面，显示修改前后体积，保存、退出、重启。CLI、SDK 与工作台读回的修订、掩膜摘要和体积一致。用实际增删的体素数及网格行列式独立复算体积差。终止 Worker 后无半成品发布。

### M4 空间协作、实时反馈与研究回放 · Alpha 2

**主用例**　在公开案例的分割副本中引入一处已知扰动。研究人员在第 14 层圈选 ROI、发送修改请求，然后继续读第 22 层。外部 Agent 经 CLI 或 SDK 独立取景，组合相邻切片和正交观察，按授权开稿、复查并回复候选。工作台侧栏展示实际进度。审核者点“查看差异”回到原位，核对 CT、前后掩膜、体积差及校验报告后裁决。关闭会话后按 `runId` 只读回看。保留参考标签仅供独立评价使用。该用例可在接入 Pi 之前运行。

**Alpha 2 通过条件**　缩放、翻转、切换检查和重启后，重新打开评论仍命中同一组目标体素。验证留言不触发会话，询问只产生回复，请求修改允许在 ROI 内开稿提审。演练无需修改的回复、批准、拒绝、过期基线、越界写入、会话改派、投递重试和进程重启。同一投递只生成一组预期操作回执，ROI 外变化体素数为零，批准前认可版本保持原值。输出候选相对独立参考的变化和失败原因。

### M5 Core 独立发布与 Web 集成 · v1.0

| 并行工作 | 交付与验收 |
| --- | --- |
| Core 完整算子与互操作 | 完成点距和已定义的表面距、连通域、布尔运算、显式重采样、平面切割、NIfTI/mesh/BINARY SEG 子集导出。验证切割互补性、Slicer 对照及回读。用另一器官的公开 CT 和掩膜跑通相同工作流 |
| 项目交接与备份 | 用同一数据分别验证项目副本和工作空间恢复。对照 ID、来源记录、本地认可版本和多次导入的行为 |
| Python SDK 与算法接入 | 按第 14.1 节用 uv 测试、构建并在独立环境安装。Python 脚本读取固定修订、提交结果、重试并提审，TypeScript SDK 与 CLI 交叉验证 |
| 可选 Python 研究计算 | 验证许可、取消、超时、输出越界、隔离环境不可用、授权失效和重连。以公开样例执行一次有界脚本并回看输入与输出 |
| Core 发布验证 | 从发布物启动服务，独立运行 SDK、CLI、Skill 和最小嵌入宿主。复跑第 4.1、4.4 节的无界面及原生浏览器接入用例，验证第二种 Harness、任务恢复及升级迁移，出具依赖锁、兼容性矩阵、许可证与 SBOM |
| Studio Web 发布 | 按第 12.2 节启动，浏览器冷缓存且外网断开时打开随附案例，验证导入、WebGL、编辑、刷新恢复、导出、日志脱敏和资源释放。以独立页面和 iframe 两种方式返回同一评论位置 |
| 共享 Agent SDK 与 Studio 助手 | 按第 12 节从 ClinMesh 提取共同能力和 UI 组件，验证两个宿主的契约、模型选择、思考强度、上下文管理、UI Action、工具等待和崩溃恢复。先用模拟 provider 测试，再用获授权模型和公开案例复跑 Alpha 2 |

Core 发布以独立算子、互操作、外部 Agent 和嵌入验收为准。Web 工作台对已验证的 Core 版本执行无模型和启用助手两条路径。两项发布分别报告性能、失败用例和覆盖的运行环境。实际接入 ClinMesh 业务系统另行安排。

### 后续 · 数字病理与其他扩展

**病理 WSI 接入建议**　v1.0 之后，先用 ClinMesh 的 `tiled-pyramid` 只读来源验证分层取图和宿主切换，再以本地原片验证 OpenSlide 区域解码与 OpenSeadragon 按需浏览。第二步接通比例尺、矢量标注、空间评论、Agent 概览和局部观察、候选复核与项目迁移。第三步验证 DICOM WSI 的多分辨率、稀疏帧、多焦平面、光路和色彩配置。病理各阶段单独验收，CT 的 M0–M5 只保留资源类型和能力边界。[详细设计与验收用例](research/pathology.md)

只有 M0–M5 的核心闭环稳定后，才加入统一 Model Provider、nnInteractive 等交互分割、其他专项模型、训练与评估能力。未来的模型输出必须是同一 Artifact/Mask Patch 协议的候选结果；多期影像、血管树、专科研究应用在相同 Core 上扩展。数据反馈流程为：经授权、审核的修订 → 版本化数据集 → 独立评估 → 人工批准模型/skill 版本 → 回归测试 → 受控发布和回滚；不允许 Agent 自主修改临床审核规则。

## 16. 测试与 Benchmark 方案

### 16.1 数据准备

默认肝脏案例采用与 liver-atlas 同源的 TCIA Colorectal Liver Metastases 数据。公开清单列出 CT 和 DICOM SEG，具体病例的编码、几何完整性与文件哈希需在 M0 核验。liver-atlas 的十例使用本地顺序号，本地仓库提供裁剪后的派生数据，缺少原始 ID 映射。选例以可复现的 TCIA 来源清单为准。`case01` 在命令示例中表示示例目录名。[数据集与归因](https://doi.org/10.7937/QXK2-QG03) · [发布清单](https://www.cancerimagingarchive.net/collection/colorectal-liver-metastases/) · [liver-atlas 数据说明](https://github.com/CaiZongyuan/liver-atlas/blob/b611559ae4717b4a3fe2d6bc7b0fbbd7797e705a/DATA.md)

1. 选择一套规则 CT 和具有明确源引用的 BINARY SEG，优先含肝脏和独立病灶标签。记录发布版本、公开案例 ID、序列与实例清单、来源 DOI、大小、SHA-256、许可、排除理由及构建版本。
2. 核对各帧到 CT 的映射，保存参考系、网格、分割对象编码、逐对象体素数、重叠区域和标志点对照。由原始标签生成 NIfTI 往返测试输入，记录转换和归因。
3. 默认案例包附带可离线打开的影像、参考分割、初始视图和来源说明。清单与构建步骤入库，发布时校验案例包，保留署名、DOI、许可链接和修改说明。首次编辑从来源修订建立草稿。原始来源、人工修订、模型预测分别标识。[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
4. 另准备非肝脏 CT 与掩膜，复用相同流程。数学 phantom 验证方向、各向异性、边界、重采样和已知体积。Agent 盲测使用隔离的输入与评价数据，按第 16.4 节执行。

### 16.2 测试矩阵

| 类别 | 主要测试 | 初始通过要求 |
| --- | --- | --- |
| Contracts | schema、版本、错误映射、CLI JSON、未知字段 | HTTP、TypeScript SDK、Python SDK 和 CLI 使用一致的校验及错误语义 |
| 本地服务 | 并发启动、目录别名、崩溃、独立授权、退出重连 | 每个工作空间只有一个写入服务，故障恢复不重复发布，项目权限与事件互相隔离 |
| Python SDK | uv 锁定检查、wheel 基础安装、NumPy 可选安装、非等距非对称网格、ROI、异步重试 | 独立环境可连接服务，回读体素和空间一致，重试返回原回执 |
| Geometry | LPS/RAS、非等距体素、方向、翻转、裁剪、qform/sform、frame mismatch | 数学真值、landmark 对照；无静默翻转 |
| IO | CT 位置排序与 HU、BINARY SEG 多帧乱序、稀疏层、重叠、错误源引用和往返 | 无损路径逐对象逐体素及空间一致，错误配对与未支持编码显式失败 |
| Annotation | brush/erase、重叠、undo/redo、冲突、draft、失效派生资源 | 精确重放；无源数据覆盖 |
| Spatial | 体积、距离、连通域、布尔、split、mesh | 容差先按数学定义冻结；切割不变量精确成立 |
| Job/Storage | kill worker/service、duplicate key、部分文件、磁盘满 | 可恢复或清晰失败；无半提交、重复提交 |
| 审核 | 首次批准、并行草稿、旧基线、拒绝、部分采纳、恢复、授权过期 | 认可版本只由有效的人审推进，同一请求只有一次裁决，全部差异可复现 |
| 项目包 | 导出并发、离线导入、缺引用、损坏、幂等重试、主动复制 | 新副本可追溯、须本地认可，重试返回原副本，故障无半提交 |
| 工作空间备份 | 活跃任务期间备份、异机恢复、目标占用、损坏、重新授权 | 身份、历史和本地认可版本延续，目标已有内容受保护，任务按回执恢复 |
| 空间评论 | 留言、询问、请求修改、切换视图、投递重试、会话改派 | 仅显式发送触发 Agent，询问无法改动草稿，改派后只有一个接收方，回复指向原修订 |
| 独立与共享观察 | 用户在第 22 层，助手检查第 12–16 层。分享一次、切换跟随、滚动接管、断线和返回原位 | 独立观察期间主视口、焦点和笔划无变化，接管后迟到事件失效，观察图无界面特效 |
| 复合观察 | 多尺度坐标、分项失败、预算不足、补取、过期候选 | 与同参数原子操作证据一致，未覆盖区域可辨认，缺必要项时禁止提审 |
| 视觉反馈 | 收起面板、慢任务、停止竞争、断线、减少动效、键盘审核、显示差异 | 进度对应真实事件；停止入口可达，动态效果退出后仍能辨识状态，视口方向和影像像素无污染 |
| 研究运行 | 会话关闭、事件重放、历史裁决、换机、证据缺失、复算 | 回看零医学写入、零代码及模型执行。复算另建运行，保留原始证据与差异 |
| Python 研究计算 | 代码或范围更改、授权拒绝、隔离不可用、超时和回收 | 缺少有效许可或隔离时不执行，失败无半成品，脚本输出只进入允许的结果类型 |
| 外部算法 | 正确提交、错误网格、过期输入、局部补丁、重复上传 | 校验失败不推进草稿，成功后来源可查且只发布一次 |
| 完整编辑器 | 页面与 iframe、只读、跨来源、卸载重挂、切换项目 | 仅当前授权挂载可收到有效消息，保存事件可对应到 Core 回执 |
| 嵌入 | 最小宿主、缺失几何、切换检查、过期事件 | 首帧成功才通知，几何不足时禁用三维定量操作，旧请求与订阅已释放 |
| Permissions | UI session、CLI auth、越权、path traversal、外发 | 无未经授权的资源访问或发布 |
| Integration | 浏览器人类、外部 CLI、Pi faux/真实 provider | 共享操作语义、版本与审计 |
| 独立发布 | 隔离目录安装、无界面运行、最小网页嵌入、切换检查、升级恢复 | 仅靠 Core 发布物和声明依赖可复现同一修订，迟到事件只归属原检查 |
| Web | 无模型、外网断开、冷缓存、页面刷新、重复提交 | 随附案例可用，任务可找回，重试只写一次 |

对空间浮点误差，建议规则网格 index/world 正反变换误差 ≤1e-4 mm 作为初始测试目标（对实际 affine 条件数、数据精度和有效范围建立适用限制）；同 grid binary mask 的体积应与数学计数精确或在浮点容差内一致；Slicer 对照使用相同 Mask、spacing、单位及统计口径，不能用两种不同的平滑网格直接断定算法错误。具体表面距离和跨网格容差根据定义、采样误差冻结。

**Slicer 对照操作**　先选择同一正交参考网格和无未处理父变换的分割。明确使用 Labelmap，将 `visibleSegmentsOnly` 设为 `"False"`。独立核对 `segmentId` 与标签映射、方向、多个标志点、逐对象体素数及异或差异。间距 `0.5 × 0.75 × 2 mm` 的 `10 × 8 × 6` 实心体素块应有 480 个体素、360 mm³。重叠编辑用例显式选择 `Allow overlap`，另测互斥分区。保存 Slicer 版本、参数、统计表和差异区域，排查时先查坐标与覆盖规则。

### 16.3 性能预算与验收

首期基线为 8 核 CPU、16 GiB RAM、4 GiB 独显、NVMe SSD、Chromium WebGL2，1920×1080、设备像素比 1。固定操作系统、GPU 驱动、浏览器、Node 和 Worker 版本，记录实际纹理类型和三角面数。以下数值是首版验收目标。已完成的局部实验仅覆盖掩膜解码和连续数组切面读取。[复现脚本](../benchmarks/volume_layout.py) · [实测记录](research/volume-performance.md)

| 档位 | 512×512 规则 CT | 固定交互负载 | 通过条件 |
| --- | --- | --- | --- |
| 基础 | 300 层，5 个对象 | 打开、滚动、编辑、重建、重启 | 完整通过 Alpha 1 及交互延迟目标 |
| 常规 | 600 层，20 个对象 | 三正交 MPR、10 个对象可见、1 个编辑中，同时重建一个对象 | 保持下列前台时延和资源预算，交互结果与空闲时一致 |
| 压力 | 1000 层，100 个以上对象 | 轮换显示分组、请求全部显示、跨层跳转、批量重建和取消 | 可按切面合成或分批处理，明确显示加载与降级状态。能继续查看原始切片、完成局部编辑并无损保存，零崩溃和静默漏层 |

**资源上限**　下表为首期默认调度预算，按实际布局的字节数估算再分配。缓存达到上限的 80% 时先回收未固定对象。达到上限后按第 6.2 和 8.3 节降级或延后任务。浏览器、原生库及驱动可能在预算外产生额外分配，因此验收还要检查实际进程峰值。

| 资源 | 初始预算 | 计量范围 |
| --- | ---: | --- |
| 单工作台 CPU 数据 | 1.5 GiB | 切片、解码缓冲、活动掩膜、网格、预取及在途二进制数据。切片缓存最多 768 MiB，包含在总额内 |
| 单工作台 GPU | 1.5 GiB | 纹理、网格、画布与帧缓冲估算。单独记录进程显存采样和上下文丢失次数 |
| Core 和受管 Worker | 4 GiB | 全服务并发任务的预计驻留输入、工作缓冲和输出。预留 512 MiB 用于前台交互，分别报告进程私有提交、驻留页和共享文件映射 |
| 整机运行余量 | 至少 2 GiB 可用物理内存 | 低于水位暂停新重型任务、取消预取并回收缓存。多宿主试验按实际整机读数判断 |

| 指标 | 起止口径与目标 |
| --- | --- |
| 已索引病例首屏 | 服务就绪后从打开病例到第一张正确、可交互的原始轴位，冷应用缓存 p95 ≤3 s。另记服务启动、导入、首次预览和完整 MPR 就绪时间 |
| 前台滚动和旋转 | 已加载内容连续操作 30 s，目标 60 FPS，p95 帧时间 ≤33 ms。另记长帧数和最慢帧 |
| 画笔预览 | 指针事件到局部像素显示 p95 ≤50 ms |
| 草稿提交 | 单层 64×64 区域内连续 100 笔，包含排队和事务，抬笔到持久化回执 p95 ≤250 ms。记录最大未确认笔数、积压时间和冲突率 |
| 病例切换 | 来回切换两例 20 轮，检查旧视图、订阅、映射和 GPU 资源释放。固定相同缓存状态后，后 5 轮与前 5 轮稳定期的内存中位数增幅 ≤10% |
| 正式计算 | 按对象体素数、输出面数及并发场景报告 p50/p95、峰值内存、取消耗时和失败率。后台繁忙时复跑交互测试 |

每档记录数据清单、摘要、重叠比例与操作轨迹。冷应用缓存和热缓存各重复至少 20 次启动，注明 OS 文件缓存状态。每类交互轨迹至少重复三轮，记录每轮分位数。缺少对应规模的真实输入时，性能测试可以使用有标识的合成负载，原始数据空间验收仍用真实 CT 和 SEG。任何数值错误或越界修改均判失败。

### 16.4 Agent 标注 Benchmark

固定同一个多模态模型、模型版本、任务、图像可用信息、turn/token/时间预算、病例集合和许可，比较：A 纯 UI/Computer Use；B CLI/SDK + 基础可视图像；C UI SDK + CLI；D 完整 Medical Observation + Action + Spatial Tools。先在可计算真值的 phantom 及受控扰动的真实参考 Mask 上评估，再进行真实任务研究。B/C 等方法若缺少图像观察，应明确区分信息预算差异；此对照不能将可访问图像数量的差异误认为 UI 协议的收益。记录候选修改 Dice、HD95、病灶级召回、误检、clDice（血管）、局部错误修复率、误改范围、操作成功率、医生审核用时、模型调用数、token/费用和完成时间。使用独立专家或保留 reference labels 评估；不将 ground truth 提供给标注 Agent，不混合参考引导实验和无参考实验。报告失败病例、无改善/退化情况和置信区间或至少每例结果；不以少量样本证明普遍临床性能。

增加原子调用和复合调用对照。在同一 `runId` 所指的初始数据快照上分别创建两次运行，固定观察位置、分辨率和有效像素预算，核对证据摘要和空间映射。分别报告往返次数、首份可用证据耗时、总耗时、重复像素量、复核缺项和重试成本。按观察、计算、等待人工三段统计，保留失败样本。

## 17. 风险、待决策与交付清单

| 风险/未知 | 验证和缓解 |
| --- | --- |
| Cornerstone 在复杂三维表面编辑、显存占用、非标准 DICOM 的支持边界 | M0 真实病例 Spike；主渲染适配层可替换；P0 限定输入 |
| UI SDK 较新、shadcn registry/文档不一致 | 锁版本，测试生成组件、权限和 action；业务组件 wrapper 隔离 |
| Hono 5 API 及 CLI 快速变化 | adapter 封装，契约测试，核实补丁版本及迁移 |
| ClinMesh 会话模块依赖 HIS，Pi API 仍在演进 | 先确认可共享的代码和测试边界，再验证无 HIS 运行、授权重绑、模型切换、工具重放和独立人审 |
| ClinMesh 现有二维帧描述缺少完整患者坐标 | 挂载时探测几何能力，核验三维来源后开放对应操作，见第 4.4 节 |
| liver-atlas 本地案例缺少原始映射，TCIA 首例编码待测 | M0 以来源清单、配对、解码和空间对照选例，保存排除原因 |
| Python 原生库和浏览器解码器的环境差异 | 固定依赖，验证离线加载、Worker 健康检查与 WebGL 能力，记录测试环境和失败原因 |
| 多视图和多 Mask 的内存预算 | 无损主存储、派生 cache、共享 volume、局部 patch、profiling |
| 跨空间标注、患者坐标错误 | 数学 phantom + 真实对照、显式 frame/grid、失败关闭 |
| 通用 Agent 医学视觉可靠性未知 | 候选草稿、限制修改范围、独立 verifier 与专家审核；不宣传临床效果 |
| 真实数据授权、外发及敏感信息 | 公开许可 fixture、本地默认、显式授权、审计及合规评估 |

当前采用独立 Core、可嵌入影像引擎、Web 工作台、宿主管理 Pi 会话、通用领域模型和默认肝脏案例。技术路线沿用 React + shadcn UI SDK base、Hono 5、CLI Anything、Cornerstone3D、SimpleITK 和 VTK。连续 CT、分块掩膜、增量修订、JSONL 和文件映射为首期实现路线。M0 核验 Node 版本、SQLite 驱动、GPU 兼容性和原生库开销。

项目交接与工作空间恢复的身份规则见第 5.4、5.6 节，宿主复用与授权见第 4.2、13 节，评论任务范围见第 10.3 节。按第 16.3 节实测后，在同一组数据和轨迹上复验任何性能参数调整。共享 Agent SDK 的发布位置和产品名称可在发布前确定。

Core 交付可复用服务、Python Spatial Engine、TypeScript 与 Python SDK、CLI、Skill、可嵌入的 Imaging/Annotation Engine、最小宿主、项目包和备份工具、外部算法示例及案例校验工具。Web 交付 Studio 静态资源、iframe 示例、基于共享 Agent SDK 的可选 Pi 适配器和默认肝脏案例包。两者均附启动说明、API 与权限文档、自动化测试、基准报告、ADR、许可证和 SBOM。

## 18. 开发任务与依赖

以下任务均属于 P0，节点为最迟验收时间。依赖列表示可开工的前置条件，发布节点还须满足第 15 节相应验收条件。

| ID | 节点 | 任务 | 依赖 | 完成条件 |
| --- | --- | --- | --- | --- |
| DATA-01 | M0 | 选择公开 CT 和匹配 SEG，确认编码、许可与哈希 | 无 | 可复现获取，确认 BINARY 类型及源引用 |
| INF-01 | M0 | 初始化 TypeScript 工程、Worker 的 uv 项目、CI 和依赖锁 | 无 | 最小浏览器示例与 Worker 可分开启动，uv 锁定检查通过 |
| GEO-01 | M0 | 定义资源、患者参考系、网格、标签与空间测试 | INF-01 | 体素中心、RAS/LPS、变换顺序、单位和存储顺序通过独立坐标对照 |
| SEG-01 | M0 | 直接解码 CT 与 BINARY SEG，核对 MPR、overlay、mesh | DATA-01, GEO-01 | 按第 3.4、16.2 节保存 Slicer 逐对象统计、重叠关系和异或结果 |
| PERF-01 | M0 | 在原始配对数据上复核连续读取、8 层分块、重叠和边界 | SEG-01 | 记录每种读法的载荷、解码时间和峰值，含空对象、非整字节宽度、尾块及缺帧拒绝用例 |
| STORE-01 | M1 | SQLite、不可变修订、暂存、提交、回执及恢复 | GEO-01 | 故障注入和重启后无半提交 |
| SVC-01 | M1 | 服务发现、并发启动、工作空间独占、宿主授权与重连 | STORE-01 | 多宿主共用一个写入服务，原宿主关闭后任务仍可查，服务重启可恢复 |
| API-01 | M1 | Operation Registry、Hono 5、TypeScript SDK、CLI、Worker 输入输出契约 | SVC-01 | 同一操作在独立服务上可发现、执行和查询，结果与来源可验证 |
| PROJ-01 | M1 | 创建、打开、检查项目及固定资源引用 | API-01 | 两个客户端分别打开不同项目，资源查询和写入范围互相独立 |
| IO-01 | M1 | 三层存储、CT 只读映射、掩膜索引、二进制切片和格式导入 | PERF-01, PROJ-01 | 清除缓存后原始空间、HU、标签与摘要均可复现 |
| IMG-01 | M2 | Cornerstone 共享卷、帧质量、MPR、缓存与最小宿主 | IO-01 | 缺帧不能误作有效输入，切换后资源释放，显存受限时验证切面降级 |
| OBS-01 | M2 | 无界面 slice、overlay、crop 和空间映射 | IO-01 | 观察像素能定位已知点 |
| ANN-01 | M2 | 多对象掩膜、增量补丁、检查点、背压与撤销重做 | IO-01 | 回放逐体素一致，擦除重叠对象互不影响，中断后恢复到最后回执，冲突可检测 |
| EMB-01 | M2 | 在独立的最小网页中接入可嵌入编辑器 | IMG-01, ANN-01 | 仅用公开包与 CLI 交叉核对修改，回执到达后显示已保存，切换检查时隔离迟到事件 |
| UI-00 | M2 | 工作台、项目选择、影像库、单层精修与多平面阅片 | EMB-01 | 跨模式保留定位与草稿，跨项目隔离编辑，同一笔划与最小宿主、SDK 结果一致 |
| SP-01 | M3 | JSONL、文件映射、优先调度、volume、reconstruct 与回执 | IO-01 | 数学真值、真实病例、终止与重试通过 |
| PERF-02 | M3 | 最小宿主运行基础与常规档，采集前台延迟、后台重建与内存 | EMB-01, SP-01 | 保存固定轨迹、冷暖分位数、纹理及进程用量，复核完整性 |
| UI-01 | M3 | Web 工作台资源、三维、测量、历史与恢复 | UI-00, SP-01 | Alpha 1 案例可离线完成并复现 |
| REV-01 | M4 | 固定候选、审核事件、认可版本与差异计算 | ANN-01 | 首次批准、并发批准、拒绝和恢复均可追溯 |
| CMT-01 | M4 | 留言、询问和修改请求，物理锚点、回复与候选关联 | OBS-01, REV-01 | 原位定位、三种权限、会话改派与重复投递可验证 |
| RUN-01 | M4 | 研究运行事件、固定证据、快照、归档与回看 | CMT-01, SP-01 | 断线可续接，旧证据可定位，回看无副作用 |
| OBS-02 | M4 | 独立取景、概览、连续切片、局部复核与复合操作 | RUN-01 | 与原子操作的像素和空间结果一致，缺项可重试 |
| AGT-01 | M4 | 外部 Agent 的 CLI/SDK、Skill、ROI、回复与提审 | OBS-02 | 无 GUI 处理评论，提审、重放和越权测试通过 |
| UX-01 | M4 | 视图分享、跟随与接管，助手活动条、证据缩略图、停止与运行轨迹 | UI-01, OBS-02 | 对照第 11.4 节验证独立观察、慢任务、断线、动效开关和键盘操作 |
| UI-02 | M4 | 圈选与回复定位、审核队列、差异叠加、并排比较与人工裁决 | UX-01, AGT-01 | 完成 Alpha 2，暂离后能重回待审位置，核对每次裁决后的版本及队列 |
| SP-02 | M5 | 剩余 P0 空间算子、导出回读及另一器官 | SP-01, ANN-01 | 第 8 节 P0 算子及互操作测试通过 |
| PROJ-02 | M5 | 项目副本、来源映射、重复导入与本地独立认可 | RUN-01 | 保留原审核记录，研究证据离线可回看，副本须本地认可，导入重试返回原副本 |
| BACKUP-01 | M5 | 工作空间一致性备份、换机恢复和授权重建 | PROJ-02 | 延续身份、历史及本地审核，核对摘要，异常中断可恢复 |
| ALG-01 | M5 | 外部算法取数、暂存、校验、提交及脚本示例 | REV-01, SP-01 | 受控局部修改可审，错误空间与过期提交被拒绝，重试无重复 |
| PY-01 | M5 | 第一方 Python SDK、独立 uv 锁、NumPy 支持、wheel 与源码包 | ALG-01, CMT-01 | 在隔离环境复现第 9.4 节，跨入口核验修订、数组、权限与重试 |
| PERF-03 | M5 | 最小宿主跑三档负载、100+ 对象、内存压力和多宿主回归 | PERF-02, SP-02, PY-01 | 第 16.3 节性能报告含降级路径、完整性校验及资源回收证据 |
| CORE-01 | M5 | 独立发布服务、双语言 SDK、CLI、Skill 和嵌入包 | PERF-03, AGT-01, BACKUP-01 | 独立环境跑通最小宿主、外部算法和 Agent，报告与 SBOM 齐备 |
| WEB-01 | M5 | Web 几何工作台、项目迁移、完整页面与 iframe、离线示例包 | UI-02, SP-02, PROJ-02 | 冷缓存离线完成案例，嵌入、卸载、恢复与权限测试通过 |
| EXEC-01 | M5 | 可选 Python 隔离执行器、一次性计算授权和结果回收 | PY-01, RUN-01 | 脚本可回溯，超额终止，隔离不可用时保留代码草稿 |
| SDK-01 | M5 | 从 ClinMesh 提取共享 Agent SDK、活动反馈组件和契约测试 | AGT-01 | 两端用同一契约验证模型发现、思考强度、活动状态、压缩与恢复 |
| PI-01 | M5 | Studio 注入影像工具，接入 UI Bridge 与 Pi | SDK-01, UI-02, EXEC-01 | 计算授权与医学审核独立，重启、重复投递及 Alpha 2 主用例通过 |
| REL-01 | M5 | Web 工作台发布与集成评估 | CORE-01, WEB-01, PI-01 | 对已发布的 Core 验证无模型和启用助手两条路径，附性能报告和 SBOM |

优先执行 DATA-01 和 INF-01。取得真实配对输入并验证跨运行时空间后，尽早用 CLI 和最小宿主读取同一份修订。

---

## 附录：参考来源与验证说明

- Cornerstone3D 功能：[Overview](https://www.cornerstonejs.org/docs/getting-started/overview/)；[repository](https://github.com/cornerstonejs/cornerstone3D)。
- OHIF 可扩展架构：[Extensions](https://docs.ohif.org/platform/extensions/)；[repository](https://github.com/OHIF/Viewers)。
- 医学空间：[SimpleITK Fundamental Concepts](https://simpleitk.readthedocs.io/en/master/fundamentalConcepts.html)；[VTK](https://vtk.org/)；[DICOM Segmentation IOD](https://dicom.nema.org/medical/dicom/current/output/chtml/part03/sect_A.51.html)。
- 前端：[UI SDK](https://ui-sdk.dev/)、[Built for Agents](https://ui-sdk.dev/docs/agents)、[shadcn 4.24.0 release](https://github.com/shadcn-ui/ui/releases/tag/shadcn%404.24.0)。
- 后端：[Hono v5 release](https://github.com/honojs/hono/releases/tag/v5.0.0)、[Hono CLI](https://hono.dev/docs/agents/cli)、[Hono Best Practices](https://hono.dev/docs/guides/best-practices)。
- Agent-native CLI：[CLI Anything](https://github.com/HKUDS/CLI-Anything)、[Hub docs](https://github.com/HKUDS/CLI-Anything/blob/main/docs/hub/index.md)。
- [Pi Durable README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md) 说明会话、工具任务和授权等待的运行语义。
- 已有技术实验：[liver-atlas README](https://github.com/CaiZongyuan/liver-atlas/blob/main/README.md)、[Data and methods](https://github.com/CaiZongyuan/liver-atlas/blob/main/DATA.md)。

### 本轮源码核对基线

| 项目与提交 | 已核对的依据 | 在本项目中的用途 |
| --- | --- | --- |
| [Open Artifacts `95e061f`](https://github.com/openartifactsai/open-artifacts/tree/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69) | `docs/integrating.md`、`packages/type-server/src/history.ts`、`packages/docs-core/src/history.ts`、`artifact-types/docs/reference/versions.md` | 本地服务和嵌入分层、作者归组、哈希复用、追加式恢复 |
| [ClinMesh `2739b33`](https://github.com/CaiZongyuan/clinmesh/tree/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e) | `agent-runtime`、`infrastructure/agents`、`imaging-viewer.tsx`、`packages/contracts/src/imaging.ts` | 宿主适配、Pi 功能复用、空间和临床助手的能力边界 |
| [liver-atlas `b611559`](https://github.com/CaiZongyuan/liver-atlas/tree/b611559ae4717b4a3fe2d6bc7b0fbbd7797e705a) | `DATA.md`、`scripts/spatial.py`、`public/data` | 教学案例、掩膜重叠与测量对照 |
| [3D Slicer `v5.12.4`](research/slicer.md) | MRML、Transforms、Markups、Segment Editor、Segment Statistics | 体影像空间、标注语义与跨工具对照 |
| [PathJX-01 `ebce394`](research/pathology.md) | `apps/web/src/viewer/coordinates.ts`、`python/tiles`、`apps/cli/cli/images.go` | 未来病理视口、坐标回投与 Agent 观察设计参考 |

ClinMesh 的依赖目录锁定 `@open-artifact/harness-kit@0.18.0`，本地 Open Artifacts 参考仓库为 `@openartifactsai/harness-kit@0.28.2`。本方案借鉴其分层方式。若后续需要协议互通，须按实际版本验证包名、生命周期和消息格式。源码核对为静态阅读，工程接口、运行效果及量化指标仍按各里程碑实测。
