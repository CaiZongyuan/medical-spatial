# Medical Spatial 可以借鉴 3D Slicer 的哪些设计

2026-12-15 · 核对版本为 3D Slicer 5.12.4。建议先让 Core 在无界面环境下完成导入、编辑、定量与恢复，Web Studio 通过公开 SDK 接入。Slicer 用于独立复核。下列用例给出推算的预期值，实测结果由 M0 起逐项记录。[项目计划 §3、§15、§16](../plan.md)

## 用同一份数据恢复不同视图

MRML 场景用节点引用组织数据。数据节点持有影像或分割，同一数据节点可以关联多个显示节点，分别指定颜色和适用视图。存储节点描述文件、压缩和坐标约定。一个分割还可同时持有二值标签图和闭合表面。[MRML 节点与场景](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/developer_guide/mrml_overview.md?plain=1#L10-L35)

建议 Core 用固定修订关联影像、掩膜和派生表面，项目清单记录资产位置和校验值，`scene` 保存引用与视图参数。用两个窗口打开同一病例，各自调窗、切换显隐。重启后核对两套显示设置、同一份影像哈希及分割修订。[项目计划 §5](../plan.md)

## 让脚本复用界面的计算逻辑

Segment Statistics 的界面将分割节点 ID 写入参数节点，再调用 `computeStatistics()`。官方 Python 示例直接创建同一个 `SegmentStatisticsLogic`，按对象 ID 读取结果。[界面调用](https://github.com/Slicer/Slicer/blob/v5.12.4/Modules/Scripted/SegmentStatistics/SegmentStatistics.py#L200-L209) · [脚本示例](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/developer_guide/script_repository/segmentations.md?plain=1#L697-L713)

建议把测量定义、输入修订、`segmentId` 和单位写入 Core 操作契约。先用 CLI 批量测量，再从 Web 打开相同修订复算，逐对象核对数值、单位、输入哈希和算法版本。[项目计划 §8、§9](../plan.md)

## 用两个点核验方向和变换顺序

Slicer 内部用 RAS，DICOM 用 LPS，两者前两轴反向。父变换可以串联，移除后恢复原位置。固化会把变换写入数据并解除关联，非线性变换固化到体影像时会重采样。[坐标约定](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/user_guide/coordinate_systems.md?plain=1#L225-L242) · [变换树与固化](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/user_guide/modules/transforms.md?plain=1#L30-L47)

Markups 可查看原始和变换后的控制点，直线长度取两端世界坐标的距离。建议 Core 的标注保存参考系与 LPS 毫米坐标，测量引用标注修订。对照时先把局部坐标沿父链映射到世界 RAS，再将前两项取反。[控制点](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/user_guide/modules/markups.md?plain=1#L158-L166) · [线长计算](https://github.com/Slicer/Slicer/blob/v5.12.4/Libs/MRML/Core/vtkMRMLMarkupsLineNode.cxx#L80-L88)

取 RAS 端点 `(2,3,4)` 和 `(5,7,4)`，先沿 X 正向平移 10 mm，再绕原点的 Z 轴按右手定则旋转 90°。预期世界 LPS 为 `(3,-12,4)` 和 `(7,-15,4)`，线长 5 mm。交换变换顺序仍得 5 mm，因此须逐点检查位置。规则网格索引与世界坐标往返误差初定为 ≤ 10⁻⁴ mm。[项目计划 §16.2](../plan.md)

## 明确每笔编辑能改动哪些对象

Segment Editor 首次选择源影像时确定分割网格，之后切换源影像会改变强度工具的输入，修改网格另有入口。可编辑范围和覆盖策略独立设置，默认覆盖全部对象，也可仅覆盖可见对象或允许重叠。[分割网格](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/user_guide/modules/segmenteditor.md?plain=1#L42) · [编辑限制](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/user_guide/modules/segmenteditor.md?plain=1#L74-L83)

建议 Core 每笔校验目标、网格、可编辑区域和覆盖策略。肝脏内补画病灶时，Slicer 选 `Allow overlap`。分别在肝脏显示及隐藏时从同一基线落笔，核对两次病灶增量相同、肝脏体素差为零，撤销后交集恢复。再用两个互斥分区测试跨界笔划，检查双方增减的体素能否在同一修订中提交并一起撤销。[项目计划 §7](../plan.md)

## 逐对象核对体积

Segment Statistics 默认只统计可见对象，存在父变换时先复制分割并固化。Labelmap 按体素数乘三轴间距之积计算体积。Scalar Volume 只统计与所选影像重叠的区域，Closed Surface 使用闭合表面。[对象筛选与固化](https://github.com/Slicer/Slicer/blob/v5.12.4/Modules/Scripted/SegmentStatistics/SegmentStatistics.py#L415-L468) · [体积公式](https://github.com/Slicer/Slicer/blob/v5.12.4/Modules/Scripted/SegmentStatistics/SegmentStatisticsPlugins/LabelmapSegmentStatisticsPlugin.py#L92-L101) · [统计插件](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/user_guide/modules/segmentstatistics.md?plain=1#L7-L43)

建议先在无父变换的同一正交网格上对照，将参数 `visibleSegmentsOnly` 设为字符串 `"False"`。用间距 0.5 × 0.75 × 2 mm 的实心 10 × 8 × 6 体素块，Labelmap 应得 480 个体素、360 mm³。真实 CT 与 BINARY SEG 逐对象记录体素数差和体积绝对误差，计数要求完全一致。再对两个掩膜逐体素异或，查出体积相同但位置偏移的情况。若有偏差，依次核对对象映射、网格、重采样记录和统计插件。[项目计划 §8.2、§16](../plan.md)
