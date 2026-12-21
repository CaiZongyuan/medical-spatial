# 新功能评估与接入指南

从研究者要完成的一件事开始。先在真实案例或合成体模上跑一遍现有流程，找出缺失的操作，再决定改动落在哪一层。小改动可直接在任务或 PR 中记录结论。

## Agent 接入与参考源码

先写出一个 Agent 在关闭 Studio 后也能完成的用户任务。例如，定位指定修订的病灶，取一个小区域观察，计算掩膜体积，返回能在 Studio 原位打开的证据。将其作为评估新依赖和工作流的基准。纯视口交互由宿主提供。

- **按需发现与调用。** 从 CLI 或 SDK 查询当前授权范围的可用操作，只在选定操作后读取详细 schema。优先返回资源引用、修订、单位和结构化摘要。观察时按区域和分辨率读取证据，记录传输字节数和工具往返次数。
- **可中断与可恢复。** 长任务返回任务标识。宿主重连后按标识找回进度与回执，重试沿用幂等键。研究者在影像上评论时，用固定修订、空间锚点和授权会话定位原任务。候选修改进入人工审核。
- **独立测量成本。** 在相同设备、输入与缓存条件下比较改动前后 Core 冷启动、空闲内存、首次观察时间、任务耗时和峰值内存。嵌入阅片另测首帧、交互延迟与资源释放。把外部算法环境的启动成本单列，按需启用。[现有性能计划](plan.md#16-测试与-benchmark-方案)

参考源码保存在本地 `.references/`。表中记录查阅版本，运行时依赖以工作空间锁文件为准。大型仓库采用稀疏检出，按需用 `git -C .references/<仓库目录> sparse-checkout add <子目录>` 扩展。

| 本地目录 | 上游与查阅版本 | 优先阅读 |
| --- | --- | --- |
| open-artifact | [Open Artifacts 95e061f](https://github.com/JimLiu/open-artifact/tree/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69) | `docs/integrating.zh-CN.md`、`packages/harness-kit/src/harness.ts`，工具、会话唤醒、按需打开编辑器 |
| ohif-viewers | [OHIF 83e374b](https://github.com/OHIF/Viewers/tree/83e374ba47df126ff0987806ee55ddeae9fdc75d) | `modes/longitudinal/src`、`platform/core/src/services`，工作模式与服务组合 |
| cornerstone3D | [Cornerstone3D 48fccf0](https://github.com/cornerstonejs/cornerstone3D/tree/48fccf0f4e9d234bc4791e904634187f6d8795b3) | `packages/core/src`、`packages/tools/src`，体数据缓存、渲染与测量 |
| Slicer | [3D Slicer b634cf4](https://github.com/Slicer/Slicer/tree/b634cf4212b905d2e2e3579a829edc5af9eb1ee7) | `Modules/Scripted/SegmentEditor`、`Libs/MRML`，分割编辑与空间参考 |
| fslpy | [FSL Python 6a5a9da](https://git.fmrib.ox.ac.uk/fsl/fslpy/-/tree/6a5a9dac7b2abc45e69b0a4a2eb52d1e8d1f41e2) | `fsl/wrappers`、`fsl/transform`，外部工具调用与坐标变换 |
| niivue | [NiiVue 63f1dbc](https://github.com/niivue/niivue/tree/63f1dbc2a89922ee51ee2964bbb94bb831f8a187) | `packages/niivue/src/nvimage`，神经影像与 NIfTI 处理 |
| liver-atlas | [Liver Atlas 0e9ebb4](https://github.com/CaiZongyuan/liver-atlas/tree/0e9ebb48c0f45a85a7ee653179534204e9d1d259) | `src/review-data.js`、`scripts/spatial.py`，标签重叠与路径分析 |

## 评估深度

| 改动 | 开始开发前回答 | 交付证据 |
| --- | --- | --- |
| 视口交互或界面调整 | 哪个操作容易出错，怎样更快完成 | 操作前后对照，键鼠行为和相邻功能回归 |
| 测量工具 | 选取什么对象，采用哪种几何定义、坐标和单位 | 已知答案的样例、几何错位处理、读回结果 |
| 空间算法 | 现有算子缺少什么，采用哪种算法和误差口径 | 独立计算对照、失败样例、耗时与峰值内存 |
| 专科研究模块 | 谁在什么检查上完成哪组任务，哪些输入可选 | 实际案例、交互原型、脚本复算、禁用模块后的常规阅片 |
| 大型依赖或计算引擎 | 现有实现在哪里达到限制，候选方案的实际收益是什么 | 同设备同数据基准、构建增量、故障回退及维护成本 |

涉及多类改动时，按实际风险结合上表。遇到代价高、存在真实取舍且后人难以从代码推断原因的决策，记录 ADR。新领域概念写入[词汇表](../GLOSSARY.md)。

## 确定归属

| 需求 | 首选接入点 | 开发方法 |
| --- | --- | --- |
| 一组研究材料、配色或初始视图 | 案例包 | 声明来源、版本、许可、完整性与初始场景，验证离线打开 |
| 面板、导航、应用布局 | Studio | 复用宿主提供的项目、检查、选择和视口状态 |
| 可嵌入的拾取、相机同步、标注交互 | 浏览器影像或标注引擎 | 通过公开控制器暴露操作，原生 DOM 宿主验证挂载、切换与销毁 |
| 网格比较、坐标变换 | spatial | 保持函数可在浏览器和 Node 中运行，用固定向量验证 |
| 复用已有操作完成专科分析 | 研究模块 | 工作流调用公开 SDK，独立定义角色、指标和所需能力，界面按需加载 |
| 通用计算缺口 | contracts、Core，按需使用 Worker | 先定义输入输出，再注册操作，验证权限、资源预算、重试和历史回放 |
| 外部模型 | Python SDK 与算法网关 | 按授权读取 ROI，记录算法版本和输入修订，按结果类型返回候选或测量 |

## 成熟项目的复用路线

先通过现有 Studio 和 SDK 复现研究任务。离线原型只展示部分功能。正式工作台已有分割编辑、三维表面、空间测量、几何操作、草稿和审核入口。逐项记录已覆盖的能力和缺口，优先把已有工具放进用户能找到的位置。[工作台](../apps/studio/src/components/StudyWorkspaceView.tsx) · [几何工具](../apps/studio/src/components/GeometryWorkbenchPanel.tsx)

| 研究任务 | 复用方式 | Medical Spatial 负责的部分 |
| --- | --- | --- |
| 从研究目录打开检查、切换序列、定位测量 | 参考 OHIF 的模式如何组合序列列表、视口、分割与测量追踪面板。浏览器引擎已依赖 Cornerstone Core，新增测量工具优先试用版本兼容的 Cornerstone Tools | 绑定当前授权、检查、修订与空间锚点，验证原生宿主可独立挂载。先用一条长度测量检查键鼠冲突、切换与销毁。[OHIF 模式源码](https://github.com/OHIF/Viewers/blob/83e374ba47df126ff0987806ee55ddeae9fdc75d/modes/longitudinal/src/index.ts) · [工具源码](https://github.com/cornerstonejs/cornerstone3D/tree/48fccf0f4e9d234bc4791e904634187f6d8795b3/packages/tools/src/tools/annotation) |
| 勾画、修订与统计 | 参考 3D Slicer 的编辑器、效果注册与参数管理。现有 Worker 使用 SimpleITK、VTK 等库。依赖 Slicer 运行时的功能评估独立脚本或扩展对接 | 保留重叠标签、草稿与审核语义。先用一组多标签数据验证逐对象回传、体素计数和物理位置，父变换应用后再从 RAS 转 LPS。[Segment Editor 源码](https://github.com/Slicer/Slicer/blob/b634cf4212b905d2e2e3579a829edc5af9eb1ee7/Modules/Scripted/SegmentEditor/SegmentEditor.py) · [已有 Slicer 对照](evidence/M3/MS-27.md) |
| 结构 MRI 脑提取 | 通过可选的外部进程调用已安装的 FSL BET，Windows 上可用 WSL。记录适用许可、版本和参数。FSL 大部分软件的免费许可限非商业用途，商业集成及再分发需单独核对授权 | 从精确修订导出完整三维 T1 NIfTI，校验输出脑掩膜的体素类型、尺寸、仿射和空间来源，再作为候选结果回传并叠加复核。[BET](https://fsl.fmrib.ox.ac.uk/fsl/docs/structural/bet.html) · [Windows 安装](https://fsl.fmrib.ox.ac.uk/fsl/docs/install/windows.html) · [许可](https://fsl.fmrib.ox.ac.uk/fsl/docs/license.html) |

评估第三方实现时，记录上游版本、许可、实际引用的包或脚本、输入输出、体积与耗时、升级验证办法。先验证公开 API。需要移植源码时明确可移植的最小单元、第三方声明和后续维护责任。涉及工作台模式选择时，用同一检查比较交互、跨入口复算和卸载成本。[技术选型](plan.md#3-参考项目与技术选型)

### MRI 验证顺序（提案）

1. **单序列结构像。** 先用可公开复算的三维 T1 NIfTI 验证导入、任意强度单位显示、正交切面、方向标志点和导出回读。覆盖 qform 与 sform 冲突。当前读取器仅处理三维标量及额外维度为 1 的数据。[NIfTI 实现](../engine/spatial/src/medical_spatial_engine/nifti_io.py)
2. **可选外部算法。** 用同一份 T1 在独立 FSL 环境生成 BET 二值掩膜。核对独立运行与工作台返回的结果。先验证全卷回传及新建分割集合，已有 Python SDK 的 ROI 草稿示例依赖明确的源分割和目标对象。任务失败或取消时保留输入与已有修订。[Python SDK](../packages/sdk-python/README.md)
3. **多序列配准。** 用同一检查的 T1 和 T2 验证 FLIRT。矩阵采用固定手性、按体素尺寸缩放的坐标。结合源与目标图像几何转换到 LPS，检查左右方向、独立标志点与逆变换。[FLIRT 坐标约定](https://fsl.fmrib.ox.ac.uk/fsl/docs/registration/flirt/faq.html)
4. **独立评估四维与扩散数据。** fMRI 需要时间轴、采样间隔和处理历史。扩散 MRI 需要逐卷梯度方向、b 值及变换记录。按研究任务补充数据合同和测试样例后再选择相应工具。

## 实施与验收

1. **复现用户任务。** 写明输入案例、目标动作和可检查的结果。查询公开操作目录，试跑已有能力。需要对照外部实现时，记录其版本、数据条件和评价方法。
2. **确定最小改动。** 先试用已有工具组合。若存在独立的研究流程，列出模块所需数据、权限、入口、面板及退出行为。新工作区包同步补充依赖边界检查。[模块决策](adr/0008-study-modules.md) · [依赖检查](../scripts/check-deps.mjs)
3. **验证关键假设。** 先用一个正常样例和一个能暴露问题的边界样例做验证。算法明确零基体素中心、LPS 毫米、网格、输入修订、单位、容差与空输入行为。交互原型验证预览、确认、取消和切换检查。根据结果决定继续、缩小范围或暂缓。
4. **接入公开入口。** 通用操作在 Core 注册版本、模式、权限、幂等语义和运行时 schema。用 SDK 和 CLI 验证公开调用。专科流程提供脱离 React 的执行入口。需要 Agent 调用时显式注册工具及授权范围，按当前任务核验。[操作注册](../packages/core/src/operation-registry.ts) · [Studio 工具注册](../apps/studio/src/ui-bridge/tool-registry.ts)
5. **验证交付。** 比对界面与脚本使用的修订、参数、数值、单位和来源。按改动覆盖失败恢复、旧项目、资源释放与性能。记录适用范围、已知限制及回退方式，执行对应的[公开入口验证](development.md)。

## 例子：比较两种保留区域

候选研究问题是同一肝脏分割上，参考保留区域与指定平面正侧的保留体积相差多少。先固定 CT、分割修订和对象 ID。方案 A 取参考保留区域与全肝的交集。方案 B 使用平面分割，明确法向、容差和平面内体素归属。两者均按体素物理体积计算，差值采用 B 减 A，单位为 mL。

先通过公开 SDK 组合 `segmentation.intersect`、`spatial.splitByPlane` 和 `spatial.volume`。用独立体素计数核对结果，交换 A/B 后检查差值反号。若已有计算满足准确性与资源要求，专科模块只需负责角色、方案、比较与展示。若产生大量临时成果，再依据测量数据评估通用只读统计操作。
