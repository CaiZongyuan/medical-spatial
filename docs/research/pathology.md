# 全视野病理切片接入设计

2026-12-15 · 未来扩展提案。首期 CT 开发只需划清坐标和取图接口，病理阅读器及解码依赖在后续按需加载。PathJX-01 仅作设计参考，以下基于静态源码和规范核对。[实施计划](../plan.md)

## 两种影像如何共用 Core

研究项目同时引用 CT、病理扫描和来源关联。宿主描述检查、取材部位、标本、蜡块、玻片与扫描之间已知的关系。Core 保存影像修订与关联依据。研究者可以从 CT 上的关注区域打开相关玻片，分别保存两个视图和锚点。将 CT 点投到玻片上需要另有经过验证的配准及适用范围。只有病例或标本关联时，界面提供并排查看和人工对应标记。

```mermaid
flowchart TB
  P[研究项目] --> C[CT 体影像修订]
  P --> S[WSI 扫描修订]
  C --> V[Cornerstone3D · 切面和体素]
  S --> W[独立病理视口 · 金字塔和瓦片]
  V --> A[患者 LPS 锚点]
  W --> B[原图像素锚点]
  A --> R[空间评论、候选、审核与研究运行]
  B --> R
```

## 三处值得借鉴的实现

下列 PathJX-01 源码位置均相对本地 `references/PathJX-01/`，核对提交 `ebce394351dc2702ec4e0ad41df13ba95359d924`。

| 参考 | 已有行为 | Medical Spatial 的选择 |
| --- | --- | --- |
| PathJX-01 | 先申请浏览描述，OpenSeadragon 再按视野取瓦片。OpenSlide 选择原生分辨率，按有效范围读取并生成边缘尺寸正确的 JPEG | 首个独立原片试验采用同样的读图分层，按需加载浏览控件和读取器。缓存与权限沿用 Core。`docs/guides/reading-system/05-viewer-and-coordinates.md` · `python/tiles/src/pathjx_tiles/service.py#L263` |
| PathJX-01 | 浏览坐标补回裁剪原点。CLI 拼接、裁剪并报告实际原图范围、输出尺寸、横纵尺度和缩放状态 | 将位置、尺度、来源和变换随 Agent 观察一起返回。低倍概览与高倍视野共享原图锚点。`apps/web/src/viewer/coordinates.ts#L7` · `apps/cli/cli/images.go#L173` |
| ClinMesh | `tiled-pyramid` 描述单张玻片的多级 JPEG，按 `level/column/row` 读取，最高保留 20×，显式标注 `colorManaged: false` | 先对接现有只读数据源。其最高保留层可以作为本地像素参考。需要原片测量或回写时核实原图身份、变换、标定及颜色处理。[影像契约](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/packages/contracts/src/imaging.ts#L150) · [读取器](https://github.com/CaiZongyuan/clinmesh/blob/2739b3363c7b6e958ac7cab88d9bb9ee15071f6e/apps/server/src/modules/diagnostics/application/pathology-slide-reader.ts#L20) |

## 位置与测量契约

`slide` 表示一次扫描。一次重复扫描产生新的图像参考，即使玻片标签相同，也须显式建立映射。`slide.describe` 返回固定修订、参考图身份、全图宽高、有效区域、各级宽高与瓦片尺寸、到参考图的变换、可选 `mppX` 和 `mppY`、标定来源、色彩配置和可用能力。以 `source-level0` 或 `retained-level0` 区分原片与宿主保留层。数据源层号、显示层号、物镜倍率分别记录。[OpenSlide API](https://openslide.org/api/python/) · [OpenSeadragon TileSource](https://openseadragon.github.io/docs/OpenSeadragon.TileSource.html)

位置持久化采用参考图左上外边界为 `(0,0)`，X 向右、Y 向下，像素中心为 `(i+0.5,j+0.5)`。矩形范围左闭右开。用实际返回区域 `[x0,y0,w,h]` 及输出 `W×H` 将未旋转裁片的零基像素中心索引 `(u,v)` 映射为 `x=x0+(u+0.5)·w/W`、`y=y0+(v+0.5)·h/H`。带旋转、翻转、留白或二次缩放时，返回完整变换及有效像素范围。仅在从浏览局部坐标进入参考图时加一次有效区偏移。

用例取有效区原点 `(12000,3400)`，浏览局部点 `(512,1024)` 应回到 `(12512,4424)`。以该点作为裁片左上边界，读取 `1024×512` 并输出 `512×256`，首个输出像素中心对应 `(12513,4425)`。这组测试可以发现重复加偏移、层号颠倒和半像素误差。`apps/web/tests/viewer-coordinates.test.tsx#L6`

长度按 `hypot(dx·mppX, dy·mppY)` 得 µm，面积按 `areaPx²·mppX·mppY` 得 µm²。缺少可信标定时仅报告 px 或 px²。按倍率放大显示不会补充物理标定。保留原始 ICC 配置和实际颜色处理记录，颜色敏感的分析应使用可追溯的解码区域。显示 JPEG 的重采样、编码与颜色处理仅代表该次观察。

## 浏览、标注与 Agent

- `slide.tile` 按视口请求可见瓦片，缓存键含固定修订、参考图、层、行列、焦平面、光路和渲染配置。快速拖动时取消旧请求，切换检查后拒收过期结果。复用已有金字塔，限制解码并发、打开的文件句柄和缓存字节。底图可独立于分析结果打开。
- `slide.overview` 和 `slide.region` 依次提供概览和局部证据。Agent 可按锚点申请更高分辨率，在实际可用级别返回结果并标明降采样。观察权限始终服从宿主。ClinMesh 的临床助手沿用结构化读取范围。玻片标签图、宏观图和其他关联图需要独立授权。
- 先支持点、线、矩形和多边形。按参考图坐标建空间索引，只加载当前视野相交的几何。分析采样区独立定义物理尺寸、步长、所需分辨率及覆盖范围。热图按级生成可回收的显示瓦片。候选绑定原图区域、输入摘要、算法版本和证据，进入草稿、差异和人工审核。大范围掩膜按局部分块表达。
- 项目包若声明自包含，应包含获准迁移的完整扫描依赖及标注历史。仅有宿主远程阅片权时，导出前明确缺少哪些可迁移资产，避免将临时访问地址写入项目包。

## 建议实施顺序

| 阶段 | 范围与验收 |
| --- | --- |
| 首期 CT | 将 `RegularGrid`、患者坐标和 MPR 约束限于体影像。场景、授权、任务和研究运行按资源能力组合。检查 CT 首屏构建依赖 |
| W1 只读 | 先接 ClinMesh 现有 `tiled-pyramid`，再验证一例可追溯的本地 SVS。通过缩放、旋转、非零偏移、边缘瓦片、非二倍原生层级、缺失标定与取消测试 |
| W2 协作 | 低倍落点、高倍复核、跨瓦片画多边形、独立观察、回到原位、提审、保存及重启。观测图回投误差按输出像素计，连续坐标往返与整数裁剪误差分开报告 |
| W3 互操作 | 以 DICOM WSI 验证总像素矩阵、原点与方向、稀疏帧、多焦平面、光路和关联图。分别显式处理每层的几何、原生单位和色彩。首个默认读取器只声明实测过的格式子集 |

DICOM 显微图像可将多个分辨率和关联图组织在同一序列中。焦平面与分辨率是独立维度。切片物理坐标中的 X/Y 偏移按毫米给出，相关 Z 偏移按微米给出，适配器按具体字段转换并保留原值。与 CT 的患者坐标分别解析。[DICOM WSI 概览](https://dicom.nema.org/dicom/dicomwsi/index.html) · [显微图像矩阵和方向](https://dicom.nema.org/medical/dicom/current/output/chtml/part03/sect_C.8.12.14.html)
