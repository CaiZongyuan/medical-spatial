# Medical Spatial

Medical Spatial 是面向影像研究的本地计算内核与可嵌入 Web 工作台设计。研究人员、应用和 Agent 通过同一套操作契约引用影像、编辑分割、复核空间测量并追溯修订。

## 项目进度

当前处于原型验证阶段。首个目标是让命令行和网页打开同一例 CT 与参考分割，编辑掩膜、重建表面，并核对修改前后的体积与修订。

- [实施计划](docs/plan.md) · [领域词汇](GLOSSARY.md) · [架构决策](docs/adr/)
- [3D Slicer 对照](docs/research/slicer.md) · [数字病理扩展](docs/research/pathology.md)
- [影像存储与读取微基准](docs/research/volume-performance.md)

## 复现存储实验

安装 uv，将 [liver-atlas](https://github.com/CaiZongyuan/liver-atlas) 放在本仓库的同级目录。从本仓库根目录运行以下命令。

```sh
uv run --python 3.12 benchmarks/volume_layout.py ../liver-atlas/public/data
```

实验比较公开派生掩膜的存储布局，并在临时目录生成合成体数据测量切面读取耗时。

## 许可

项目原创代码与文档按 [MIT](LICENSE) 许可。引用的数据及第三方材料遵循各自的许可和署名要求。[样例数据来源](https://github.com/CaiZongyuan/liver-atlas/blob/main/DATA.md)
