# Liver AI & 3D Workbench (`uv` 独立示例工程)

面向 **Medical Spatial Core** 的独立 `uv` Python 工程，用最小改动贯通三条核心主线：

1. **外部模型病灶 / 器官 / 血管 / 肝段预测**：将深度学习运行时（PyTorch + TotalSegmentator，或远程 GPU HTTP 服务）完全隔离在 Core 之外，通过公开协议从 Core 导出标定 NIfTI CT、跑推理、再用 `nifti.importMask` 原子写回多结构分割修订。
2. **一键全结构 VTK 3D 重建 + `liver-atlas` 核心空间分析**：自动批量调用 Core `spatial.reconstruct` 输出 `.msbg` 二进制 3D 表面，并移植 `liver-atlas` 的三项核心分析到患者 **LPS 毫米**空间：
   - **病灶预测审查**：逐病灶 AI 覆盖率、零覆盖漏检预警、重叠标签简单求和 vs 并集去重总体积；
   - **血管中心线与病灶风险追踪**：3D Lee 骨架 + 局部半径 + 26 邻域物理最短路径树 + AI 漏检血管段标红；
   - **Couinaud 8 肝段切除 A/B 方案模拟**：实时计算保留肝体积/占比与保留区内病灶并集体积。
3. **面向其他软件的解耦集成方式**：提供独立的 FastAPI 微服务与零依赖 WebGL2 双通道半透明 3D 审查面板（支持 `iframe` + `postMessage` 嵌入），ClinMesh、Web 工作台或桌面端无需引入 PyTorch / VTK 即可复用全部能力。

---

## 目录结构

```text
examples/liver-ai-workbench/
  pyproject.toml                     # uv 依赖与可选 [ai] CUDA/TotalSegmentator 扩展
  cases/
    registry.json                    # 声明式案例目录与每个案例绑定的 uv 脚本清单
    scripts/
      run_liver_atlas_case.py        # CRLM 肝脏病例：下载 -> Core -> AI预测 -> VTK 3D -> 空间分析
      run_idc_lung_case.py           # IDC 胸部 512x512 DICOM 病例：下载校验 -> Core -> 5结构 VTK 3D -> AI预测
      run_custom_ct_predict.py       # 任意本地 NIfTI CT -> 模型预测 -> Core VTK 3D
  src/liver_ai_workbench/
    case_runner.py                   # 白名单 uv 案例脚本执行器（支持源码查看与实时日志流）
    atlas_io.py                      # 读取 liver-atlas 病例并导出严格标定 NIfTI (RAS+ mm)
    core_bridge.py                   # 严格通过 medical-spatial Python SDK 与 Core 通信与批量 VTK 重建
    models.py                        # 可插拔推理适配器 (totalsegmentator / http / atlas-replay / heuristic-smoke)
    spatial_analysis.py              # 病灶审查、Lee 血管中心线追踪、Couinaud 切除 A/B 模拟 (LPS mm)
    catalog.py                       # 实时公开案例下载校验与模型配置/权重下载管理
    bundle.py                        # 自包含 3D MSBG + 空间分析审查包构建
    server.py                        # 供外部软件调用的 FastAPI 微服务 (/v1/case-directory, /v1/models, /v1/core/predict, /viewer)
    cli.py                           # liver-ai 命令行入口
    static/index.html                # 案例目录 + uv 脚本实时运行终端 + WebGL2 Fresnel 半透明 3D 面板
  tests/
    test_spatial_analysis.py         # 几何标定、空间分析、案例脚本目录与 FastAPI 回归测试
```

### 新增一个案例（零改动平台代码）

只需在 `cases/scripts/` 放入一个标准 `uv` Python 脚本，并在 `cases/registry.json` 注册案例元数据、脚本文件名与参数选项即可自动出现在界面左侧的「案例目录」中，点击即可查看源码、改参数并一键 `uv run` 流式运行。

---

## 快速开始（`uv` 管理）

前提：在仓库根目录先完成 Core 构建（`pnpm build` 和 `uv sync --directory engine/spatial --locked`）。

### 1. 安装基础环境（分析 + Core 桥接 + Web 服务，零 PyTorch）

```powershell
uv sync --directory examples/liver-ai-workbench
```

### 2. （可选）安装真实 GPU 推理环境（PyTorch CUDA + TotalSegmentator）

```powershell
uv sync --directory examples/liver-ai-workbench --extra ai
```

> 若本机已有 TotalSegmentator 权重（`~/.totalsegmentator/nnunet/results`），会直接复用，无需重复下载。

---

## 三种核心用法

### 用法 A：一键跑通 `liver-atlas` 病例（导入 Core → 批量 VTK 3D 重建 → 空间分析 → 打开 3D 审查页）

```powershell
uv run --directory examples/liver-ai-workbench liver-ai demo-atlas `
  --atlas <path-to-liver-atlas> `
  --case case01 `
  --serve
```

- 默认使用 `--backend atlas-replay` 零 GPU 秒级跑通完整闭环（导入 Core CT/参考分割/预测分割 → Core VTK 重建全部 `.msbg` 3D 表面 → 跑病灶漏检审查、血管中心线风险路径与 S5–S8 / S6–S7 切除模拟）。
- 打开浏览器 `http://127.0.0.1:43210/viewer?case=case01` 即可体验双通道 Fresnel 半透明 3D 肝脏、血管中心线追踪和肝段切除对比。

### 用法 B：对真实 CT 运行 TotalSegmentator 病灶 / 血管 / 肝段预测并写入 Core

```powershell
# 1) 本地 NIfTI CT（自动起隔离 Core 服务并完成 3D 重建）
uv run --directory examples/liver-ai-workbench liver-ai predict `
  --ct <path-to-ct.nii.gz> `
  --backend totalsegmentator `
  --task liver_and_lesions `
  --device auto `
  --case-id ct-case-01 `
  --serve

# 2) 直接对接已经运行的 Medical Spatial Core 里的固定 CT 修订
uv run --directory examples/liver-ai-workbench liver-ai predict `
  --core-url http://127.0.0.1:43100 `
  --token <bearer-token> `
  --workspace-id <workspace-id> `
  --project <project-id> `
  --volume-ref <vol-id>@1 `
  --backend totalsegmentator `
  --task liver_full
```

支持的 `--task`：
- `liver_vessels`：肝血管 + 肝病灶/肿瘤（`Dataset008_HepaticVessel`）
- `liver_fast`：快速全肝轮廓（`Dataset297`）
- `liver_segments`：Couinaud 8 肝段 S1–S8（`Dataset570_ct_liver_segments`）
- `liver_and_lesions`：`liver_fast` + `liver_vessels`
- `liver_full`：`liver_fast` + `liver_vessels` + `liver_segments`

### 用法 C：作为独立微服务集成到其他软件（ClinMesh / Web / 桌面端）

```powershell
uv run --directory examples/liver-ai-workbench liver-ai serve --port 43210
```

外部软件只需两步接入（零 PyTorch / VTK 依赖）：

1. **后端调用 HTTP 接口管理案例/模型并触发预测与 3D 重建**：
   - `GET /health`：探测服务与 GPU / TotalSegmentator 就绪状态
   - `GET /v1/catalog` & `POST /v1/catalog/{caseId}/prepare`：列出公开案例（内置合成体模、TCIA `CRLM-CT-1005`、IDC `LUNG1-215`、Liver Atlas 病例）并按需实时下载、校验 SHA-256、导入 Core、生成 3D 表面（传 `{"runAi": true}` 时一并跑 AI 预测）
   - `GET /v1/models`、`POST /v1/models/config`、`POST /v1/models/download`：实时切换推理后端/设备/远程 HTTP 模型地址，查看本地权重状态并按需下载 TotalSegmentator 权重
   - `GET /v1/jobs/{jobId}`：轮询实时下载、推理与 3D 重建任务进度
   - `POST /v1/predict/raw`：上传 CT `.nii.gz`，获取标定好的多结构预测掩膜下载链接（可独立部署在远端 GPU 服务器，供 `--backend http` 调用）
   - `POST /v1/core/predict`：传入 Core 的 `coreBaseUrl`、`token`、`projectId`、`volumeRef`，一键完成「拉 CT → 推理 → 写回 Core → 批量 VTK 3D 重建 → 生成审查包」并返回 `embedUrl`

> 打开 `http://127.0.0.1:43210/viewer` 后，也可直接点击顶部 **「案例库 & 模型配置」** 按钮，在界面中实时下载案例、配置/下载模型并触发 3D 重建。

2. **前端 10 行代码嵌入 3D 审查面板**：

```html
<iframe
  id="liver3d"
  src="http://127.0.0.1:43210/viewer?case=case01&embed=1"
  style="width:100%;height:720px;border:0;"
></iframe>
<script>
  const frame = document.getElementById("liver3d")
  window.addEventListener("message", (ev) => {
    if (ev.data?.protocol === "liver-ai-workbench.embed") {
      console.log("Host event:", ev.data.type, ev.data.payload)
    }
  })
  // 宿主反向控制聚焦病灶或切换肝段切除方案：
  // frame.contentWindow.postMessage({ protocol: "liver-ai-workbench.embed", type: "focusLesion", index: 2 }, "*")
  // frame.contentWindow.postMessage({ protocol: "liver-ai-workbench.embed", type: "setResection", removedSegments: [5,6,7,8] }, "*")
</script>
```

---

## 运行测试

```powershell
uv run --directory examples/liver-ai-workbench pytest -v
```

> 所有几何体积、血管路径与切除模拟均仅用于科研分析与教学对照，不构成临床诊断或手术决策依据。
