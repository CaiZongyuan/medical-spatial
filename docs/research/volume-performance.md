# 大体积 CT 阅片与重叠分割的性能边界

2026-12-15 · 适用于规则单通道 CT、同网格 BINARY SEG、浏览器三正交 MPR 和本地 Worker。下文按源码和格式规范推算数据量。首屏时间、内存峰值和编辑延迟需在目标工作站实测。[项目计划 §6、§7、§16](../plan.md)

## 浏览器何时需要整卷数据

Cornerstone3D 5.29.5 的图像缓存默认额度为 3 GiB，`getCacheSize()` 只统计图像字节。常规淘汰按最近访问时间排序，跳过带 `sharedCacheKey` 的图像。移除卷会清除对应共享标记。工作台可让三个视图共用同一卷，在最后一个视图关闭后释放卷，再检查切片缓存的回落量。[发布记录](https://registry.npmjs.org/@cornerstonejs%2fcore/5.29.5) · [缓存计量](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/cache/cache.ts#L24-L154) · [淘汰](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/cache/cache.ts#L314-L343) · [释放](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/cache/cache.ts#L210-L237)

图像卷的 `VoxelManager` 按层查找缓存。`getCompleteScalarDataArray()` 取得数组类型后会新建整卷数组，逐层复制，缺帧位置保留初始零值。对 512×512×600 的 Int16 卷，每次完整复制增加 300 MiB。十字线取值和局部笔刷可直接访问所需体素，统计前须确认相关帧已齐全。[切片查找](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/utilities/VoxelManager.ts#L1237-L1275) · [整卷复制](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/utilities/VoxelManager.ts#L1551-L1587)

启用交错渐进加载后，首批请求覆盖中间层和首尾层，随后按步长四分批补齐。允许有损预览时，邻帧副本可以暂占缺层。`FULL_RESOLUTION` 指该来源能提供的最终质量。建议把首幅预览和可测量时刻分别计时，测量前核对无损来源及所需帧的质量状态。[交错配置](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/loaders/configuration/interleavedRetrieve.ts#L29-L95) · [邻帧条件](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/loaders/ProgressiveRetrieveImages.ts#L376-L395) · [质量枚举](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/enums/ImageQualityStatus.ts#L1-L35)

同尺寸 Int16 单卷纹理在 `norm16` 路径按每体素 2 字节估算，浮点回退按 4 字节，分别为 300 和 600 MiB。启用 GPU 限制时，单轴超限可阻止分配，仅超出字节预算且无法降采样时仍可能尝试上传。应单列纹理、画布和渲染缓冲区的开销，WebGL 上下文成本含估算值。[纹理计量](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/utilities/gpuSettingsPresets.ts#L593-L657) · [分配判断](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/RenderingEngine/vtkClasses/gridFitsGpuSettings.js#L70-L102) · [显存估算](https://github.com/cornerstonejs/cornerstone3D/blob/7a6af79837f5eb727e8326e4f4199b2d121bae14/packages/core/src/utilities/gpuMemoryLedger.ts#L1-L30)

## 重叠分割如何局部更新

3D Slicer 5.12.4 合并二值标签图时，按对象提取非空范围，再检查候选层与掩膜有无共同前景体素。互斥对象可共享一层，重叠对象分层。`.seg.nrrd` 记录参考网格偏移、对象范围、层号与层内标签值。两个包围盒相交时，仍需检查实际体素。[合层实现](https://github.com/Slicer/Slicer/blob/v5.12.4/Libs/vtkSegmentationCore/vtkSegmentation.cxx#L2547-L2583) · [文件字段](https://github.com/Slicer/Slicer/blob/v5.12.4/Docs/developer_guide/modules/segmentations.md?plain=1#L20-L40)

项目可按对象保存二值掩膜、源网格偏移和局部范围，按需合成显示层。每笔只刷新受影响区域。验证时可让病灶与肝脏共享一片体素，擦除病灶边缘后检查肝脏体素数，再撤销并核对两个对象的交集和世界坐标。[编辑事务与验收](../plan.md)

## 分块与多尺度如何影响读取量

Zarr v3 的规则网格按块编码。`sharding_indexed` 可把多个独立压缩的内块放进一个存储对象，底层支持局部读取时可先读索引，再按字节范围取块。假设冷缓存、每块完整解码，读取 512×512 的 Int16 内部轴位切片，64³ 分块会触及 64 块，共解码 32 MiB，切片本身仅 0.5 MiB。选块形状时应同时测轴位滚动、跨平面跳转和局部编辑。[规则网格](https://github.com/zarr-developers/zarr-specs/blob/v3.1.0/docs/v3/core/index.rst?plain=1#L278-L303) · [分片编码](https://github.com/zarr-developers/zarr-specs/blob/v3.1.0/docs/v3/codecs/sharding-indexed/index.rst?plain=1#L33-L38) · [局部读取](https://github.com/zarr-developers/zarr-specs/blob/v3.1.0/docs/v3/codecs/sharding-indexed/index.rst?plain=1#L264-L274)

OME-NGFF 0.5 按分辨率从高到低列出数组，每级坐标变换限于缩放和平移。Neuroglancer Precomputed 按级记录块尺寸、纳米单位的体素间距和可选体素偏移。若采用多尺度预览，需另存原始 CT 的方向和 LPS 毫米变换，用同一物理标志点核对切换层级前后的位置。[OME-Zarr 多尺度](https://ngff.openmicroscopy.org/0.5/#multiscale-md) · [Neuroglancer 卷格式](https://github.com/google/neuroglancer/blob/c46344ad1bc117be9607398bdb1727a5a3f98df7/src/datasource/precomputed/volume.md?plain=1#L32-L47)

## 本地计算与表面重建

NumPy 2.5.5 的 `memmap` 可按类型、形状和字节偏移只读映射二进制数组。Worker 可映射已解码的固定修订，按层或局部范围计数。扫描整个对象时仍需访问覆盖它的数据页，应分别记录冷读与热读成本。[内存映射](https://github.com/numpy/numpy/blob/v2.5.5/numpy/_core/memmap.py#L23-L84)

VTK 9.7.2 的 Flying Edges 分四遍提取等值面，用前缀和预分配输出，每条边至多求交一次。离散标签可试用 `vtkDiscreteFlyingEdges3D`，它在不同标签间的边中点生成界面，各区域独立成网。重叠对象可逐一重建，验收时检查零面积三角形，体积沿用原网格掩膜计数。[四遍算法](https://github.com/Kitware/VTK/blob/v9.7.2/Filters/Core/vtkFlyingEdges3D.h#L7-L44) · [离散标签实现](https://github.com/Kitware/VTK/blob/v9.7.2/Filters/General/vtkDiscreteFlyingEdges3D.h#L7-L27)

## 本地微基准 · 2026-12-15

从仓库根目录执行三次下列命令。输入目录指向 liver-atlas `b611559` 的公开派生数据。脚本只读取 `cases.json` 和对应的 `.mask`，另在系统临时目录生成约 300 MiB 的合成卷。首次运行由 uv 解析脚本内的依赖。数据使用条件和位定义见 [DATA.md](https://github.com/CaiZongyuan/liver-atlas/blob/b611559ae4717b4a3fe2d6bc7b0fbbd7797e705a/DATA.md#L35)。[可复现实验](../../benchmarks/volume_layout.py)

```sh
uv run --python 3.12 benchmarks/volume_layout.py ../liver-atlas/public/data
```

运行环境为 Windows 11、i7-12700H、32 GB 级内存、Python 3.12.13、NumPy 2.5.5、zlib 1.3.2、zstandard 0.26.0（libzstd 1.6.0）。固定随机种子 20261215。下表分别取三次进程运行中各自 p50、p95 的中位数。耗时只覆盖 CPU 上的局部操作。

### 掩膜检查点

十例各取参考肝脏、门静脉、肝静脉、肿瘤集合和计划保留区，共 50 个非空掩膜。按现有裁剪形状将每个对象展开为单独的 Uint8 数组，合计 316.048 MiB。沿 X 轴逐行位压缩后合计 40.000 MiB，再按各自非空包围盒裁剪并位压缩为 14.623 MiB。以下均从同样的包围盒和位布局开始，表中大小为压缩载荷之和，未计索引、清单、历史、文件系统开销和 CT。原 `.mask` 已将多个对象打包，316.048 MiB 是展开对照值。

| 编码等级 1 | 每块深度 | 载荷 MiB | 随机取层 p50 μs | p95 μs |
| --- | --- | ---: | ---: | ---: |
| zlib | 1 | 1.005 | 31.20 | 79.41 |
| zlib | 8 | 0.922 | 79.85 | 227.54 |
| zlib | 16 | 0.918 | 123.95 | 392.91 |
| zlib | 整对象 | 0.924 | 474.05 | 2613.03 |
| Zstd | 1 | 0.742 | 24.70 | 54.12 |
| **Zstd** | **8** | **0.558** | **42.10** | **110.00** |
| Zstd | 16 | 0.546 | 54.50 | 175.23 |
| Zstd | 整对象 | 0.542 | 159.90 | 805.41 |

每个对象在自身包围盒内有放回地随机取 32 层，八组布局共用同一组位置。每组每轮 1,600 次，每次从内存中的压缩数据独立解码所在块并展开目标层。所有块字节往返和抽取平面逐体素校验通过。 Zstd 每 8 层的三轮 p95 为 106.00、110.00、122.03 μs，整对象为 801.81、805.41、859.54 μs。8 层方案给每个对象保留较少的索引项，同时将单次随机访问成本控制在接近逐层压缩的量级。此处只采样轴向读取，未计编码时间、磁盘、网络、浏览器、重放或多对象同时叠加。应在 M0 用原始 CT/SEG 复核高噪声、极薄、稀疏及跨多层结构。

### 合成 CT 的切面读取

用 NumPy 创建 `[600,512,512]` 的小端 Int16 连续数组，内容为区间 `[-1024,3072)` 内的均匀伪随机整数。只读映射并扫描整卷预热，每方向随机取 128 个切面，计时包含取视图和复制到连续输出缓冲区。每次计时后做值校验。该实验只测访问步长的影响，合成数值分布不用于估算 CT 压缩率。

| 切面 | 输出 MiB | p50 ms | p95 ms |
| --- | ---: | ---: | ---: |
| 轴位 | 0.500 | 0.179 | 0.348 |
| 冠状 | 0.586 | 0.264 | 0.405 |
| 矢状 | 0.586 | 2.133 | 3.147 |

热读时跨步最大的矢状面耗时最高。常规交互优先由一次加载的卷在 GPU 上重切，多次无界面观察可按相邻切面批量读取。冷盘首屏、跨进程传输、真实 MPR 帧时间和浏览器显存仍须按[计划第 16.3 节](../plan.md#163-性能预算与验收)验收。
