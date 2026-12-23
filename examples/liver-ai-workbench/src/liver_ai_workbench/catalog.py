"""Real-time public case catalog, on-demand dataset downloader, and live model configuration/weight manager.

Supports:
- Public datasets downloaded and SHA-256 verified on demand:
  * TCIA CRLM-CT-1005 (141-slice liver CT + 5-segment DICOM BINARY SEG, CC BY 4.0)
  * NCI IDC NSCLC LUNG1-215 (75-slice thorax CT + 5-segment DICOM BINARY SEG, CC BY 3.0)
  * Liver Atlas Cases 01..03 (local repo or GitHub public raw fetch)
  * Built-in Synthetic Liver Phantom (zero-network instant 3D CT + liver + vessels + 2 lesions + Couinaud)
- Live model configuration persistence (`workbench-config.json`):
  * Switch backend (`totalsegmentator` | `http` | `heuristic-smoke`), device (`auto` | `gpu` | `cpu`),
    custom remote HTTP inference URL, and custom weights directory at runtime.
  * Detect locally cached TotalSegmentator nnU-Net weights and trigger real-time weight downloads.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .atlas_io import load_atlas_case, write_nifti_from_zyx
from .bundle import BundleSurfaceRecord, window_ct_hu_to_u8, write_review_bundle
from .core_bridge import (
    CoreSessionContext,
    DEFAULT_REPO_ROOT,
    SurfaceStylePreset,
    _run_core_job,
    ensure_project,
    fetch_volume_as_nifti,
    import_atlas_reference_to_core,
    import_masks_to_core,
    import_volume_nifti_to_core,
    reconstruct_segmentation_surfaces,
)
from .models import create_predictor
from .spatial_analysis import run_full_liver_analysis

# TotalSegmentator task -> (nnUNet Dataset folder prefix, numeric task_id for download_pretrained_weights)
TOTALSEG_MODEL_SPECS: list[dict[str, Any]] = [
    {
        "id": "liver_vessels",
        "category": "liver",
        "organLabel": "肝脏 · 血管与肿瘤",
        "modality": "CT",
        "label": "肝脏血管 + 病灶肿瘤 (TotalSegmentator liver_vessels)",
        "datasetPrefix": "Dataset008_HepaticVessel",
        "taskId": 8,
        "outputs": ["liver_vessels", "liver_tumor"],
        "description": "检测门静脉/肝静脉血管树与肝脏占位病灶",
    },
    {
        "id": "liver_fast",
        "category": "liver",
        "organLabel": "肝脏 · 全肝与病灶",
        "modality": "CT",
        "label": "全肝轮廓 + 血管病灶 (TotalSegmentator liver_and_lesions)",
        "datasetPrefix": "Dataset297_TotalSegmentator_total_3mm_1559subj",
        "taskId": 297,
        "outputs": ["liver", "liver_vessels", "liver_tumor"],
        "description": "联合提取肝脏整体轮廓、肝内血管与占位病灶",
    },
    {
        "id": "liver_segments",
        "category": "liver",
        "organLabel": "肝脏 · Couinaud 8 肝段",
        "modality": "CT",
        "label": "Couinaud 8 肝段 + 全肝血管病灶 (TotalSegmentator liver_segments)",
        "datasetPrefix": "Dataset570_ct_liver_segments",
        "taskId": 570,
        "outputs": [f"liver_segment_{i}" for i in range(1, 9)],
        "description": "自动划分 S1–S8 八个肝段，支持切除模拟与体积统计",
    },
    {
        "id": "lung_nodules",
        "category": "thorax",
        "organLabel": "胸部 · 肺结节",
        "modality": "CT",
        "label": "肺结节与肺实质检测 (TotalSegmentator lung_nodules)",
        "datasetPrefix": "Dataset913_lung_nodules",
        "taskId": 913,
        "outputs": ["lung", "lung_nodules"],
        "description": "胸部 CT 肺结节自动检出与 3D 定位（权重缺失时按需自动下载）",
    },
    {
        "id": "total_fast",
        "category": "abdomen",
        "organLabel": "全身 · 胸腹多器官",
        "modality": "CT",
        "label": "胸腹主要脏器快速分割 (TotalSegmentator total --fast)",
        "datasetPrefix": "Dataset297_TotalSegmentator_total_3mm_1559subj",
        "taskId": 297,
        "outputs": ["liver", "spleen", "kidney_left", "kidney_right", "pancreas", "aorta", "stomach"],
        "description": "3mm 快速提取肝、脾、双肾、胰腺、主动脉与胃部轮廓并构建 3D",
    },
]

LIVER_ATLAS_RAW_BASE = "https://raw.githubusercontent.com/CaiZongyuan/liver-atlas/main/public/data"


@dataclass
class JobStatus:
    job_id: str
    kind: str
    target_id: str
    status: str = "queued"  # queued | running | succeeded | failed
    progress: int = 0
    phase: str = "queued"
    message: str = ""
    result: dict[str, Any] | None = None
    error: str | None = None
    logs: list[str] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "jobId": self.job_id,
            "kind": self.kind,
            "targetId": self.target_id,
            "status": self.status,
            "progress": self.progress,
            "phase": self.phase,
            "message": self.message,
            "result": self.result,
            "error": self.error,
            "logs": list(self.logs),
        }


class JobTracker:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, JobStatus] = {}

    def create(self, kind: str, target_id: str, message: str = "") -> JobStatus:
        job_id = f"job-{uuid.uuid4().hex[:10]}"
        job = JobStatus(job_id=job_id, kind=kind, target_id=target_id, message=message)
        with self._lock:
            self._jobs[job_id] = job
        return job

    def update(
        self,
        job_id: str,
        *,
        status: str | None = None,
        progress: int | None = None,
        phase: str | None = None,
        message: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            if status is not None:
                job.status = status
            if progress is not None:
                job.progress = max(0, min(100, int(progress)))
            if phase is not None:
                job.phase = phase
            if message is not None:
                job.message = message
            if result is not None:
                job.result = result
            if error is not None:
                job.error = error
            job.updated_at = time.time()

    def append_log(self, job_id: str, line: str, *, max_lines: int = 300) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            job.logs.append(line)
            if len(job.logs) > max_lines:
                del job.logs[: len(job.logs) - max_lines]
            job.updated_at = time.time()

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.to_dict() if job else None

    def list_recent(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            ordered = sorted(self._jobs.values(), key=lambda j: j.created_at, reverse=True)
            return [j.to_dict() for j in ordered[:limit]]

    def launch(self, job: JobStatus, fn: Callable[[Callable[[int, str, str], None]], dict[str, Any]]) -> str:
        def _runner() -> None:
            self.update(job.job_id, status="running", progress=2, phase="starting", message=job.message)

            def report(pct: int, phase: str, msg: str) -> None:
                self.update(job.job_id, progress=pct, phase=phase, message=msg)

            try:
                res = fn(report)
                self.update(
                    job.job_id,
                    status="succeeded",
                    progress=100,
                    phase="done",
                    message="Completed",
                    result=res,
                )
            except Exception as exc:
                self.update(
                    job.job_id,
                    status="failed",
                    phase="error",
                    message=str(exc),
                    error=str(exc),
                )

        t = threading.Thread(target=_runner, daemon=True)
        t.start()
        return job.job_id


def default_totalseg_weights_dir() -> Path:
    env_dir = os.environ.get("TOTALSEG_WEIGHTS_PATH")
    if env_dir and env_dir.strip():
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / ".totalsegmentator" / "nnunet" / "results").resolve()


def load_workbench_config(bundles_root: Path) -> dict[str, Any]:
    cfg_path = bundles_root / "workbench-config.json"
    defaults: dict[str, Any] = {
        "backend": "totalsegmentator",
        "task": "liver_and_lesions",
        "device": "auto",
        "modelEndpoint": "",
        "atlasDir": "",
        "weightsDir": "",
    }
    if cfg_path.is_file():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                defaults.update({k: v for k, v in loaded.items() if k in defaults})
        except Exception:
            pass
    return defaults


def save_workbench_config(bundles_root: Path, patch: dict[str, Any]) -> dict[str, Any]:
    cfg_path = bundles_root / "workbench-config.json"
    existing: dict[str, Any] = {}
    if cfg_path.is_file():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = loaded
        except Exception:
            pass
    cfg = {**existing, **load_workbench_config(bundles_root)}
    for key in ("backend", "task", "device", "modelEndpoint", "atlasDir", "weightsDir"):
        if key in patch and patch[key] is not None:
            cfg[key] = str(patch[key]).strip()
    bundles_root.mkdir(parents=True, exist_ok=True)
    cfg_path.write_text(
        json.dumps(cfg, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    return cfg


def inspect_models_status(bundles_root: Path) -> dict[str, Any]:
    cfg = load_workbench_config(bundles_root)
    weights_root = (
        Path(cfg["weightsDir"]).expanduser().resolve()
        if cfg.get("weightsDir")
        else default_totalseg_weights_dir()
    )

    torch_installed = False
    cuda_available = False
    gpu_name: str | None = None
    totalseg_installed = False
    try:
        import torch  # type: ignore[import-not-found]

        torch_installed = True
        cuda_available = bool(torch.cuda.is_available())
        if cuda_available:
            gpu_name = str(torch.cuda.get_device_name(0))
    except ImportError:
        pass
    try:
        import totalsegmentator  # type: ignore[import-not-found]  # noqa: F401

        totalseg_installed = True
    except ImportError:
        pass

    models_out: list[dict[str, Any]] = []
    for spec in TOTALSEG_MODEL_SPECS:
        ds_dir = weights_root / spec["datasetPrefix"]
        has_weights = ds_dir.is_dir() and any(ds_dir.rglob("*.pth")) or (ds_dir.is_dir() and any(ds_dir.rglob("fold_0")))
        models_out.append(
            {
                "id": spec["id"],
                "label": spec["label"],
                "taskId": spec["taskId"],
                "outputs": spec["outputs"],
                "description": spec["description"],
                "weightsReady": bool(has_weights),
                "runtimeReady": bool(totalseg_installed),
            }
        )

    return {
        "config": cfg,
        "runtime": {
            "torchInstalled": torch_installed,
            "cudaAvailable": cuda_available,
            "gpuName": gpu_name,
            "totalsegmentatorInstalled": totalseg_installed,
            "installAiHint": "uv sync --directory examples/liver-ai-workbench --extra ai",
        },
        "models": models_out,
    }


def download_totalseg_weights(
    model_id: str,
    *,
    bundles_root: Path,
    report: Callable[[int, str, str], None],
) -> dict[str, Any]:
    spec = next((s for s in TOTALSEG_MODEL_SPECS if s["id"] == model_id), None)
    if spec is None:
        raise ValueError(f"Unknown model id '{model_id}'.")

    cfg = load_workbench_config(bundles_root)
    if cfg.get("weightsDir"):
        os.environ["TOTALSEG_WEIGHTS_PATH"] = str(Path(cfg["weightsDir"]).expanduser().resolve())

    try:
        from totalsegmentator.libs import download_pretrained_weights  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "TotalSegmentator is not installed yet. Run: "
            "`uv sync --directory examples/liver-ai-workbench --extra ai`"
        ) from exc

    report(15, "downloading", f"Downloading TotalSegmentator weights for {spec['id']} (task {spec['taskId']})...")
    download_pretrained_weights(int(spec["taskId"]))
    report(95, "verifying", f"Verifying local weights for {spec['id']}...")
    status = inspect_models_status(bundles_root)
    return {"modelId": model_id, "taskId": spec["taskId"], "models": status["models"]}


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _download_url(url: str, *, timeout: int = 180, retries: int = 4) -> bytes:
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "medical-spatial-workbench/0.1"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(1.5 * attempt)
    raise RuntimeError(f"Failed to download {url} after {retries} attempts: {last_err}") from last_err


def _data_cache_root(bundles_root: Path) -> Path:
    return DEFAULT_REPO_ROOT / ".scratch" / "data"


def get_public_catalog(bundles_root: Path) -> list[dict[str, Any]]:
    data_root = _data_cache_root(bundles_root)
    cfg = load_workbench_config(bundles_root)
    local_atlas = Path(cfg["atlasDir"]).expanduser().resolve() if cfg.get("atlasDir") else None
    tcia_ready = (data_root / "tcia-crlm" / "ct").is_dir() and any((data_root / "tcia-crlm" / "ct").glob("*.dcm"))
    idc_ready = (data_root / "idc-lung1-215" / "ct").is_dir() and any((data_root / "idc-lung1-215" / "ct").glob("*.dcm"))

    def _bundle_ready(cid: str) -> bool:
        return (bundles_root / cid / "manifest.json").is_file()

    def _atlas_cached(cid: str) -> bool:
        if local_atlas and ((local_atlas / f"{cid}.mask").is_file() or (local_atlas / "public" / "data" / f"{cid}.mask").is_file()):
            return True
        return (data_root / "liver-atlas" / f"{cid}.mask").is_file()

    return [
        {
            "id": "synthetic-liver-phantom",
            "title": "内置合成肝脏研究体模（零网络瞬时就绪）",
            "organ": "Liver (Synthetic)",
            "source": "Built-in deterministic phantom",
            "license": "MIT",
            "sizeHint": "< 1 MB · 1s",
            "requiresNetwork": False,
            "cached": True,
            "bundleReady": _bundle_ready("synthetic-liver-phantom"),
            "description": "规则 HU CT + 肝脏 + 门静脉/肝静脉 + 2 枚病灶（含 1 枚漏检对照）+ 8 肝段，断网即可验证全部 3D 与分析功能。",
        },
        {
            "id": "tcia-crlm-ct-1005",
            "title": "TCIA 结直肠癌肝转移 · CRLM-CT-1005",
            "organ": "Liver (Clinical CT)",
            "source": "TCIA DOI 10.7937/QXK2-QG03",
            "license": "CC BY 4.0",
            "sizeHint": "87 MB (141 CT + 5-seg DICOM SEG)",
            "requiresNetwork": not tcia_ready,
            "cached": tcia_ready,
            "bundleReady": _bundle_ready("tcia-crlm-ct-1005"),
            "description": "真实腹部增强 CT + 肝脏/保留肝/肝静脉/门静脉/肿瘤 5 结构参考分割，支持实时跑 TotalSegmentator 预测。",
        },
        {
            "id": "idc-nsclc-lung1-215",
            "title": "NCI IDC 胸部非小细胞肺癌 · LUNG1-215",
            "organ": "Thorax / Lung (Clinical CT)",
            "source": "IDC / TCIA DOI 10.7937/K9/TCIA.2015.PF0M9REI",
            "license": "CC BY 3.0",
            "sizeHint": "52 MB (75 CT + 5-seg DICOM SEG)",
            "requiresNetwork": not idc_ready,
            "cached": idc_ready,
            "bundleReady": _bundle_ready("idc-nsclc-lung1-215"),
            "description": "公开 AWS S3 直下胸部 CT + 食管/GTV-1 肿瘤/左右肺/脊髓 5 结构参考分割，用于跨器官通用性验证。",
        },
        {
            "id": "liver-atlas-case01",
            "title": "Liver Atlas · Case 01（7 病灶重叠 + 8 肝段 + 血管）",
            "organ": "Liver (CRLM Atlas)",
            "source": "GitHub CaiZongyuan/liver-atlas (CC BY 4.0)",
            "license": "CC BY 4.0",
            "sizeHint": "2.1 MB",
            "requiresNetwork": not _atlas_cached("case01"),
            "cached": _atlas_cached("case01"),
            "bundleReady": _bundle_ready("case01"),
            "description": "经典教学病例：含 1 枚零覆盖漏检病灶（Label 03）、重叠标签 15.13 mL 差值、门/肝静脉中心线与 S5–S8 / S6–S7 切除对比。",
        },
        {
            "id": "liver-atlas-case02",
            "title": "Liver Atlas · Case 02（5 病灶 + 8 肝段 + 血管）",
            "organ": "Liver (CRLM Atlas)",
            "source": "GitHub CaiZongyuan/liver-atlas (CC BY 4.0)",
            "license": "CC BY 4.0",
            "sizeHint": "2.2 MB",
            "requiresNetwork": not _atlas_cached("case02"),
            "cached": _atlas_cached("case02"),
            "bundleReady": _bundle_ready("case02"),
            "description": "多灶肝脏病例，含完整 8 肝段划分与血管树中心线。",
        },
    ]


def _ensure_liver_atlas_files(case_id: str, bundles_root: Path, report: Callable[[int, str, str], None]) -> Path:
    cfg = load_workbench_config(bundles_root)
    if cfg.get("atlasDir"):
        cand = Path(cfg["atlasDir"]).expanduser().resolve()
        if (cand / f"{case_id}.mask").is_file():
            return cand
        if (cand / "public" / "data" / f"{case_id}.mask").is_file():
            return cand / "public" / "data"

    cache_dir = _data_cache_root(bundles_root) / "liver-atlas"
    cache_dir.mkdir(parents=True, exist_ok=True)
    needed = ["cases.json", f"{case_id}.mask", f"{case_id}.webp", f"{case_id}-labels.bits"]
    for idx, fname in enumerate(needed):
        dst = cache_dir / fname
        if dst.is_file() and dst.stat().st_size > 0:
            continue
        report(10 + idx * 8, "downloading", f"Downloading {fname} from public Liver Atlas release...")
        try:
            raw = _download_url(f"{LIVER_ATLAS_RAW_BASE}/{fname}")
            dst.write_bytes(raw)
        except Exception:
            if fname.endswith("-labels.bits"):
                continue
            raise
    return cache_dir


def _ensure_tcia_crlm(bundles_root: Path, report: Callable[[int, str, str], None]) -> Path:
    out_dir = _data_cache_root(bundles_root) / "tcia-crlm"
    if (out_dir / "ct").is_dir() and len(list((out_dir / "ct").glob("*.dcm"))) >= 141 and (out_dir / "seg").is_dir():
        return out_dir
    fetch_script = DEFAULT_REPO_ROOT / "fixtures" / "tcia-crlm" / "fetch.py"
    if not fetch_script.is_file():
        raise FileNotFoundError("fixtures/tcia-crlm/fetch.py not found in repository.")
    report(10, "downloading", "Fetching & SHA-256 verifying TCIA CRLM-CT-1005 (141 CT + SEG, ~87 MB)...")
    cmd = ["uv", "run", "--python", "3.12", str(fetch_script), "--out", str(out_dir), "--verify", "--force"]
    proc = subprocess.run(cmd, cwd=str(DEFAULT_REPO_ROOT), capture_output=True, text=True, timeout=600)
    if proc.returncode != 0:
        raise RuntimeError(f"TCIA download failed: {(proc.stderr or proc.stdout).strip()[:400]}")
    return out_dir


def _ensure_idc_lung1(bundles_root: Path, report: Callable[[int, str, str], None]) -> Path:
    out_dir = _data_cache_root(bundles_root) / "idc-lung1-215"
    manifest_path = DEFAULT_REPO_ROOT / "fixtures" / "idc-nsclc-lung1-215" / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    ct_entries = manifest["series"]["ct"]["instances"]
    seg_entries = manifest["series"]["seg"]["instances"]
    all_entries = [
        (e["relativePath"], e["s3Key"], e["sha256"])
        for e in [*ct_entries, *seg_entries]
    ]
    total = len(all_entries)
    base_s3 = "https://idc-open-data-cr.s3.amazonaws.com/"
    for idx, (rel_path, s3_key, expected_sha) in enumerate(all_entries):
        dest = out_dir / rel_path
        if dest.is_file() and _sha256_bytes(dest.read_bytes()) == expected_sha:
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        raw = _download_url(base_s3 + s3_key, timeout=120)
        if _sha256_bytes(raw) != expected_sha:
            raise RuntimeError(f"SHA-256 mismatch for {rel_path}")
        dest.write_bytes(raw)
        if idx % 5 == 0 or idx == total - 1:
            pct = 10 + int(40 * (idx + 1) / total)
            report(pct, "downloading", f"Downloading IDC LUNG1-215 ({idx + 1}/{total} DICOM files verified)...")
    return out_dir


def _build_synthetic_liver_case() -> tuple[np.ndarray, np.ndarray, dict[str, np.ndarray], list[tuple[str, np.ndarray]]]:
    nz, ny, nx = 64, 96, 96
    affine_lps = np.array(
        [
            [2.0, 0.0, 0.0, -96.0],
            [0.0, 2.0, 0.0, -96.0],
            [0.0, 0.0, 2.5, -80.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    zz, yy, xx = np.ogrid[:nz, :ny, :nx]
    liver = ((xx - 48) / 34.0) ** 2 + ((yy - 48) / 28.0) ** 2 + ((zz - 32) / 22.0) ** 2 <= 1.0
    portal = np.zeros((nz, ny, nx), dtype=bool)
    portal[26:38, 28:68, 45:51] = True
    portal[29:35, 45:51, 24:72] = True
    portal &= liver
    hepatic = np.zeros((nz, ny, nx), dtype=bool)
    hepatic[35:43, 30:66, 36:42] = True
    hepatic[36:41, 32:64, 54:60] = True
    hepatic &= liver

    l1 = ((xx - 60) ** 2 + (yy - 46) ** 2 + (zz - 30) ** 2) <= 42
    l2 = ((xx - 30) ** 2 + (yy - 50) ** 2 + (zz - 38) ** 2) <= 18
    pred_tumor = ((xx - 61) ** 2 + (yy - 46) ** 2 + (zz - 30) ** 2) <= 44
    pred_vessels = (portal | hepatic).copy()
    pred_vessels[:, :, 56:] = False

    couinaud = np.zeros((nz, ny, nx), dtype=np.uint8)
    for sx_i, x_cond in enumerate([xx < 32, (xx >= 32) & (xx < 48), (xx >= 48) & (xx < 64), xx >= 64]):
        for sz_i, z_cond in enumerate([zz < 32, zz >= 32]):
            seg_num = sx_i * 2 + sz_i + 1
            couinaud[liver & x_cond & z_cond] = seg_num

    ct_hu = np.full((nz, ny, nx), -950, dtype=np.int16)
    ct_hu[liver] = 75
    ct_hu[portal | hepatic] = 210
    ct_hu[l1 | l2] = 15
    return affine_lps, ct_hu, {
        "liver": liver,
        "portal": portal,
        "hepatic": hepatic,
        "tumor_union": l1 | l2,
        "pred_tumor": pred_tumor,
        "pred_vessels": pred_vessels,
        "couinaud": couinaud,
    }, [("Lesion_01", l1), ("Lesion_02_Missed", l2)]


def prepare_catalog_case(
    case_id: str,
    *,
    bundles_root: Path,
    workspace_dir: Path,
    run_ai: bool = False,
    report: Callable[[int, str, str], None],
) -> dict[str, Any]:
    """Download/verify a public case on demand, import to Core, optionally run configured AI, and build 3D bundle."""
    cfg = load_workbench_config(bundles_root)
    with tempfile.TemporaryDirectory(prefix=f"prepare_{case_id}_") as tmp:
        tmp_dir = Path(tmp)

        if case_id == "synthetic-liver-phantom":
            report(10, "generating", "Generating built-in synthetic liver CT phantom...")
            affine_lps, ct_hu, m, lesions = _build_synthetic_liver_case()
            with CoreSessionContext(workspace_dir) as core:
                with core.connect(timeout_s=180.0) as client:
                    project = ensure_project(client, "synthetic-liver-phantom", "Synthetic Liver Phantom")
                    ct_path = write_nifti_from_zyx(ct_hu, affine_lps, tmp_dir / "phantom_ct.nii.gz", dtype=np.int16)
                    vol_ref = dict(import_volume_nifti_to_core(project, ct_path, file_name="phantom_ct.nii.gz", name="Synthetic Liver CT")["volume"])

                    from .models import PredictedMaskSpec

                    specs: list[PredictedMaskSpec] = []
                    presets: dict[str, SurfaceStylePreset] = {}
                    for idx, (sid, lbl, role, col, op, vis, arr) in enumerate([
                        ("ref-liver", "Liver (Ref)", "liver", (211, 114, 81), 0.22, True, m["liver"]),
                        ("ref-portal", "Portal Vein (Ref)", "portal", (229, 77, 102), 0.96, True, m["portal"]),
                        ("ref-hepatic", "Hepatic Vein (Ref)", "hepatic", (66, 158, 255), 0.96, True, m["hepatic"]),
                        ("ref-tumor", "Tumor Union (Ref)", "tumor", (255, 202, 64), 1.0, True, m["tumor_union"]),
                    ], start=1):
                        p = write_nifti_from_zyx(arr.astype(np.uint8), affine_lps, tmp_dir / f"{sid}.nii.gz", dtype=np.uint8)
                        specs.append(PredictedMaskSpec(sid, idx, lbl, role, col, op, vis, p, int(np.count_nonzero(arr))))
                        presets[sid] = SurfaceStylePreset(sid, lbl, "reference", role, col, op, vis)
                    for s_i in range(1, 9):
                        arr = m["couinaud"] == s_i
                        if not np.any(arr):
                            continue
                        sid = f"seg-s{s_i}"
                        p = write_nifti_from_zyx(arr.astype(np.uint8), affine_lps, tmp_dir / f"{sid}.nii.gz", dtype=np.uint8)
                        specs.append(PredictedMaskSpec(sid, len(specs) + 1, f"Couinaud S{s_i}", "couinaud", (56, 189, 248), 0.45, False, p, int(np.count_nonzero(arr))))
                        presets[sid] = SurfaceStylePreset(sid, f"Couinaud S{s_i}", "couinaud", "couinaud", (56, 189, 248), 0.45, False, couinaud_index=s_i)

                    report(45, "importing", "Importing synthetic CT & masks into Medical Spatial Core...")
                    ref_seg_ref = dict(import_masks_to_core(project, vol_ref, specs, name="Synthetic Liver Anatomy")["segmentation"])
                    report(65, "reconstructing", "Reconstructing 3D MSBG surfaces via Core VTK...")
                    surfaces = reconstruct_segmentation_surfaces(project, ref_seg_ref, presets, key_prefix="ref_")
                    analysis = run_full_liver_analysis(
                        voxel_to_world_lps=affine_lps,
                        liver_mask_zyx=m["liver"],
                        lesions=lesions,
                        predicted_tumor_zyx=m["pred_tumor"],
                        portal_mask_zyx=m["portal"],
                        hepatic_mask_zyx=m["hepatic"],
                        predicted_vessels_zyx=m["pred_vessels"],
                        couinaud_segments_zyx=m["couinaud"],
                    )
                    manifest = write_review_bundle(
                        bundles_root / case_id,
                        case_id=case_id,
                        title="Synthetic Liver Phantom",
                        shape_zyx=ct_hu.shape,
                        voxel_to_world_lps=affine_lps,
                        surfaces=surfaces,
                        analysis=analysis,
                        core_refs={"workspaceId": core.workspace_id, "projectId": project.project_id, "volume": vol_ref, "referenceSegmentation": ref_seg_ref},
                        model_info={"name": "Built-in Phantom", "version": "1.0", "task": "synthetic", "device": "cpu", "elapsedSeconds": 0.1},
                        ct_preview_u8_zyx=window_ct_hu_to_u8(ct_hu),
                    )
            return {
                "caseId": case_id,
                "projectId": case_id,
                "volumeId": vol_ref["id"],
                "viewerUrl": f"/viewer?case={case_id}",
                "surfaceCount": len(manifest["surfaces"]),
            }

        if case_id.startswith("liver-atlas-"):
            atlas_key = case_id.removeprefix("liver-atlas-")
            atlas_dir = _ensure_liver_atlas_files(atlas_key, bundles_root, report)
            case = load_atlas_case(atlas_dir, atlas_key)
            report(40, "importing", f"Importing Liver Atlas {atlas_key} into Medical Spatial Core...")
            with CoreSessionContext(workspace_dir) as core:
                with core.connect(timeout_s=180.0) as client:
                    project = ensure_project(client, f"atlas-{atlas_key}", f"Liver Atlas {atlas_key}")
                    vol_ref, ref_seg_ref, ref_presets = import_atlas_reference_to_core(project, case, tmp_dir / "ref")
                    ct_path = write_nifti_from_zyx(case.ct_hu_zyx, case.voxel_to_world_lps, tmp_dir / "ct.nii.gz", dtype=np.int16)
                    backend = cfg["backend"] if run_ai else "atlas-replay"
                    task = cfg["task"] if run_ai else "liver_full"
                    report(55, "predicting", f"Running predictor '{backend}' ({task})...")
                    predictor = create_predictor(backend, atlas_path=atlas_dir, atlas_case_id=atlas_key, endpoint_url=cfg.get("modelEndpoint") or None)
                    pred_res = predictor.predict(ct_path, tmp_dir / "pred", task=task, device=cfg["device"])
                    pred_seg_ref = dict(import_masks_to_core(project, vol_ref, pred_res.masks, name=f"{pred_res.model_name} ({pred_res.task})")["segmentation"])
                    pred_presets = {
                        m.segment_id: SurfaceStylePreset(
                            m.segment_id, m.label, "couinaud" if m.role == "couinaud" else "prediction", m.role, m.color_rgb, m.default_opacity_3d, m.default_visible_3d,
                            couinaud_index=(int(m.segment_id.removeprefix("pred-s")) if m.role == "couinaud" and m.segment_id.startswith("pred-s") else None),
                        )
                        for m in pred_res.masks
                    }
                    report(72, "reconstructing", "Reconstructing all 3D surfaces via Core VTK...")
                    surfaces = reconstruct_segmentation_surfaces(project, ref_seg_ref, ref_presets, key_prefix="ref_") + reconstruct_segmentation_surfaces(project, pred_seg_ref, pred_presets, key_prefix="pred_")
                    report(90, "analyzing", "Running lesion audit, Lee vessel centerlines & Couinaud plans...")
                    analysis = run_full_liver_analysis(
                        voxel_to_world_lps=case.voxel_to_world_lps,
                        liver_mask_zyx=case.ref_liver,
                        lesions=case.individual_lesions(),
                        predicted_tumor_zyx=case.pred_tumor,
                        portal_mask_zyx=case.ref_portal,
                        hepatic_mask_zyx=case.ref_hepatic,
                        predicted_vessels_zyx=case.pred_vessels,
                        couinaud_segments_zyx=case.couinaud_adjusted_zyx if case.has_couinaud_segments else None,
                    )
                    manifest = write_review_bundle(
                        bundles_root / atlas_key,
                        case_id=atlas_key,
                        title=f"Liver Atlas · {atlas_key.upper()}",
                        shape_zyx=case.shape_zyx,
                        voxel_to_world_lps=case.voxel_to_world_lps,
                        surfaces=surfaces,
                        analysis=analysis,
                        core_refs={"workspaceId": core.workspace_id, "projectId": project.project_id, "volume": vol_ref, "referenceSegmentation": ref_seg_ref, "predictedSegmentation": pred_seg_ref},
                        model_info={"name": pred_res.model_name, "version": pred_res.model_version, "task": pred_res.task, "device": pred_res.device, "elapsedSeconds": pred_res.elapsed_seconds},
                        ct_preview_u8_zyx=case.ct_u8_zyx,
                    )
            return {"caseId": atlas_key, "viewerUrl": f"/viewer?case={atlas_key}", "surfaceCount": len(manifest["surfaces"])}

        if case_id in ("tcia-crlm-ct-1005", "idc-nsclc-lung1-215"):
            dicom_dir = _ensure_tcia_crlm(bundles_root, report) if case_id == "tcia-crlm-ct-1005" else _ensure_idc_lung1(bundles_root, report)
            ct_files = sorted((dicom_dir / "ct").glob("*.dcm"))
            seg_files = sorted((dicom_dir / "seg").glob("*.dcm"))
            if not ct_files or not seg_files:
                raise RuntimeError(f"Downloaded case '{case_id}' is missing CT or SEG DICOM files.")

            report(55, "importing", f"Importing {len(ct_files)} CT slices & DICOM SEG into Medical Spatial Core...")
            with CoreSessionContext(workspace_dir) as core:
                with core.connect(timeout_s=300.0) as client:
                    project = ensure_project(client, case_id, case_id.upper())
                    # Upload CT DICOM slices
                    ct_upload = project.uploads.create_session()
                    for f in ct_files:
                        project.uploads.stage_file(ct_upload["uploadSessionId"], f.name, f.read_bytes(), media_type="application/dicom")
                    study_res = _run_core_job(
                        project,
                        "study.import",
                        {"source": {"kind": "uploadSession", "uploadSessionId": ct_upload["uploadSessionId"]}, "name": case_id},
                        timeout_s=300.0,
                    )
                    vol_ref = dict(study_res["volume"])

                    # Upload DICOM BINARY SEG
                    seg_upload = project.uploads.create_session()
                    project.uploads.stage_file(seg_upload["uploadSessionId"], seg_files[0].name, seg_files[0].read_bytes(), media_type="application/dicom")
                    seg_res = _run_core_job(
                        project,
                        "segmentation.import",
                        {
                            "volume": vol_ref,
                            "source": {"kind": "uploadSession", "uploadSessionId": seg_upload["uploadSessionId"], "fileName": seg_files[0].name},
                            "name": f"{case_id} Reference SEG",
                        },
                        timeout_s=300.0,
                    )
                    ref_seg_ref = dict(seg_res["segmentation"])
                    inspected_seg = project.segmentations.inspect(ref_seg_ref)

                    palette_map = {
                        "liver": ((211, 114, 81), 0.22, True, "liver"),
                        "remnant": ((45, 212, 191), 0.30, False, "remnant"),
                        "portal": ((229, 77, 102), 0.96, True, "portal"),
                        "hepatic": ((66, 158, 255), 0.96, True, "hepatic"),
                        "tumor": ((255, 202, 64), 1.0, True, "tumor"),
                        "gtv": ((255, 202, 64), 1.0, True, "tumor"),
                        "lung": ((125, 211, 252), 0.25, True, "liver"),
                        "spinal": ((192, 132, 252), 0.95, True, "vessels"),
                        "esophagus": ((251, 146, 60), 0.95, True, "vessels"),
                    }
                    ref_presets: dict[str, SurfaceStylePreset] = {}
                    for seg in inspected_seg.get("segments", []):
                        lbl_l = str(seg.get("label", "")).lower()
                        col, op, vis, role = ((211, 114, 81), 0.8, True, "structure")
                        for kw, vals in palette_map.items():
                            if kw in lbl_l:
                                col, op, vis, role = vals
                                break
                        ref_presets[seg["segmentId"]] = SurfaceStylePreset(seg["segmentId"], seg["label"], "reference", role, col, op, vis)

                    report(72, "reconstructing", "Reconstructing reference 3D surfaces via Core VTK...")
                    surfaces: list[BundleSurfaceRecord] = reconstruct_segmentation_surfaces(project, ref_seg_ref, ref_presets, key_prefix="ref_")

                    ct_path, ct_hu_zyx, affine_lps = fetch_volume_as_nifti(project, vol_ref, tmp_dir / f"{case_id}_ct.nii.gz")
                    pred_seg_ref: dict[str, Any] | None = None
                    model_info: dict[str, Any] | None = None
                    if run_ai:
                        report(80, "predicting", f"Running {cfg['backend']} ({cfg['task']}) on real clinical CT...")
                        predictor = create_predictor(cfg["backend"], endpoint_url=cfg.get("modelEndpoint") or None)
                        pred_res = predictor.predict(ct_path, tmp_dir / "pred", task=cfg["task"], device=cfg["device"])
                        pred_seg_ref = dict(import_masks_to_core(project, vol_ref, pred_res.masks, name=f"{pred_res.model_name} ({pred_res.task})")["segmentation"])
                        pred_presets = {
                            m.segment_id: SurfaceStylePreset(
                                m.segment_id, m.label, "couinaud" if m.role == "couinaud" else "prediction", m.role, m.color_rgb, m.default_opacity_3d, m.default_visible_3d,
                                couinaud_index=(int(m.segment_id.removeprefix("pred-s")) if m.role == "couinaud" and m.segment_id.startswith("pred-s") else None),
                            )
                            for m in pred_res.masks
                        }
                        surfaces.extend(reconstruct_segmentation_surfaces(project, pred_seg_ref, pred_presets, key_prefix="pred_"))
                        model_info = {"name": pred_res.model_name, "version": pred_res.model_version, "task": pred_res.task, "device": pred_res.device, "elapsedSeconds": pred_res.elapsed_seconds}

                    manifest = write_review_bundle(
                        bundles_root / case_id,
                        case_id=case_id,
                        title=case_id.upper(),
                        shape_zyx=ct_hu_zyx.shape,
                        voxel_to_world_lps=affine_lps,
                        surfaces=surfaces,
                        analysis={"schemaVersion": 1, "coordinateSystem": "LPS", "unit": "mm", "lesionAudit": {"lesionCount": 0, "missedCount": 0, "missedLesions": [], "naiveSumVolumeMl": 0, "unionReferenceVolumeMl": 0, "doubleCountedOverlapMl": 0, "predictedTumorVolumeMl": 0, "unionDice": 0, "unionRecall": 0, "unionPrecision": 0, "lesions": []}, "vesselTracing": {}, "resectionPlans": []},
                        core_refs={"workspaceId": core.workspace_id, "projectId": project.project_id, "volume": vol_ref, "referenceSegmentation": ref_seg_ref, **({"predictedSegmentation": pred_seg_ref} if pred_seg_ref else {})},
                        model_info=model_info,
                        ct_preview_u8_zyx=window_ct_hu_to_u8(ct_hu_zyx, width=350.0 if "crlm" in case_id else 1500.0, level=40.0 if "crlm" in case_id else -600.0),
                    )
            return {
                "caseId": case_id,
                "projectId": case_id,
                "volumeId": vol_ref["id"],
                "viewerUrl": f"/viewer?case={case_id}",
                "surfaceCount": len(manifest["surfaces"]),
            }

        raise ValueError(f"Unknown public catalog case '{case_id}'.")
