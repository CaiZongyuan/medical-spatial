<h1 align="center">Medical Spatial</h1>

<p align="center"><strong>面向医学影像研究的本地工作台与计算内核</strong></p>

<p align="center">
  <a href="https://github.com/CaiZongyuan/medical-spatial/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/CaiZongyuan/medical-spatial/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-168477"></a>
  <a href="docs/compatibility-matrix.md"><img alt="Node.js 24" src="https://img.shields.io/badge/Node.js-24-417e38"></a>
  <a href="engine/spatial/"><img alt="Python 3.12" src="https://img.shields.io/badge/Python-3.12-3776ab"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>　 |　 <a href="#快速开始">快速开始</a> · <a href="#接入方式">接入方式</a> · <a href="docs/development.md">开发指南</a>
</p>

修改肝脏轮廓后，测出来的体积变了多少？在 **Medical Spatial Studio** 中，你可以对照 CT 修改分割掩膜，重建肝脏三维表面。**Medical Spatial Core** 在本地工作空间保存每次修订。研究者可以在 Python 笔记本、TypeScript 应用或智能体中指定同一版数据，复核测量结果。

![Studio 在轴位、冠状位和矢状位 CT 上叠加分割掩膜，右下角显示重建的肝脏三维表面](docs/studio.png)

*图中为 TCIA 公开病例 CRLM-CT-1005。三个切面的十字线指向患者坐标系中的同一点，右下角的肝脏表面由参考分割重建。* [数据来源与署名](fixtures/default-case-crlm-ct-1005/LICENSE-NOTICE.md)

## 快速开始

安装 Node.js 24、pnpm 11.22.0 和 [uv](https://docs.astral.sh/uv/)。uv 会自动管理 Python 3.12。请使用支持 WebGL 2 的浏览器。

```sh
git clone https://github.com/CaiZongyuan/medical-spatial.git
cd medical-spatial
pnpm start
```

启动程序会安装锁定版本的依赖、构建 Core 和 Studio，选择空闲的本地端口并在默认浏览器中打开已授权的工作台。工作空间默认保存在 `.scratch/research`。

保持终端运行。关闭标签页后，在终端按 **Enter** 重新打开。按 **Ctrl+C** 停止服务。如果之前用 `medical serve` 打开了同一工作空间，请先在原终端按 **Ctrl+C**。

开发界面时，先停止正在运行的服务，再在仓库根目录执行 `pnpm dev:studio`。保存 `apps/studio/src` 下的 React 组件或 CSS 后，Vite 会自动更新页面。修改 Core 或 Python 工作进程后，请重启开发命令。

### 复现截图中的肝脏视图

1. 如果本机还没有样例，按[公开病例指南](fixtures/default-case-crlm-ct-1005/README.md)下载 TCIA 数据，使用参数 `--out .scratch/data/tcia-crlm --verify`。Git 仓库只包含校验清单。
2. 运行 `pnpm start`。默认工作空间为空时，启动程序会校验 141 张 CT 切片和一个 DICOM SEG 文件，导入病例并打开三平面联动视图。已有其他项目时，可在 Studio 中手动将 CT 和 SEG 一同导入。
3. 选择 **Liver**，点击右下角视口中的 **重建当前对象正式 3D 表面**，对照三个切面的掩膜检查肝脏表面。
4. 用画笔或橡皮修改草稿，保存修订后与参考分割比较体积。需要他人复核时，可以在具体位置或圈选区域上留下评论。

## 接入方式

Studio、脚本和智能体通过同一套接口调用 Core。Core 将体素中心映射到以毫米为单位的患者 LPS 坐标系，并在叠加影像与掩膜前检查网格是否对齐。

| 任务 | 入口 |
| --- | --- |
| 用脚本导入 DICOM CT、DICOM SEG 或 NIfTI | [命令行工具](packages/cli/) · 运行 `node packages/cli/dist/index.js --help` |
| 用 NumPy 分析感兴趣区域，或提交掩膜供审核 | [Python SDK](packages/sdk-python/README.md) |
| 跟踪任务进度，订阅工作空间事件 | [TypeScript SDK](packages/sdk/) · [接口契约](packages/contracts/) |
| 在现有应用中嵌入影像视口或完整编辑器 | [原生 TypeScript 示例](integrations/host-example/) · [Studio iframe 示例](examples/embed-host/README.md) |
| 为智能体接入需要人工批准的工具 | [Agent SDK](packages/agent-sdk/README.md) |

## 开发与研究

- [环境配置与测试](docs/development.md) · [兼容性矩阵](docs/compatibility-matrix.md)
- [实施计划](docs/plan.md) · [领域词汇](GLOSSARY.md) · [架构决策](docs/adr/)
- [3D Slicer 对照](docs/research/slicer.md) · [数字病理扩展](docs/research/pathology.md) · [影像存储与读取微基准](docs/research/volume-performance.md)

<details>
<summary>复现存储实验</summary>

将 [liver-atlas](https://github.com/CaiZongyuan/liver-atlas) 克隆到本仓库的同级目录。在 Medical Spatial 根目录运行以下命令，比较掩膜存储布局，并用合成体数据测量切面读取耗时。

```sh
uv run --python 3.12 benchmarks/volume_layout.py ../liver-atlas/public/data
```

</details>

## 许可

项目原创代码和文档采用 [MIT 许可证](LICENSE)。截图中的 CT 和分割数据来自 Simpson 等人（2023）的 [Colorectal Liver Metastases 第 2 版](https://doi.org/10.7937/QXK2-QG03)，由 TCIA 按 CC BY 4.0 发布。详见[完整署名](fixtures/default-case-crlm-ct-1005/LICENSE-NOTICE.md)和[存储实验数据来源](https://github.com/CaiZongyuan/liver-atlas/blob/main/DATA.md)。
