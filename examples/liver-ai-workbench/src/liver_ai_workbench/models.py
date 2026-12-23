"""Pluggable external model adapters for liver / vessel / lesion / Couinaud segment prediction.

Keeps heavyweight deep-learning runtimes (PyTorch, TotalSegmentator, nnU-Net, or remote GPU HTTP
services) strictly outside Medical Spatial Core. Every adapter normalizes outputs onto the input
CT's exact spatial grid (calibrated mm units + consistent sform/qform) so `nifti.importMask`
never fails on missing units or header drift.
"""

from __future__ import annotations

import os
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

import httpx
import nibabel as nib
import numpy as np

from .atlas_io import AtlasCaseData, load_atlas_case, read_nifti_as_zyx, write_nifti_from_zyx


@dataclass(frozen=True)
class PredictedMaskSpec:
    segment_id: str
    segment_number: int
    label: str
    role: str  # "liver" | "portal" | "hepatic" | "vessels" | "tumor" | "couinaud" | "remnant"
    color_rgb: tuple[int, int, int]
    default_opacity_3d: float
    default_visible_3d: bool
    nifti_path: Path
    voxel_count: int
    label_value: int | None = None  # None => binary {0, 1} mask


@dataclass(frozen=True)
class ModelPredictionResult:
    model_name: str
    model_version: str
    task: str
    device: str
    elapsed_seconds: float
    masks: list[PredictedMaskSpec]
    metadata: dict[str, Any] = field(default_factory=dict)


class ModelPredictor(Protocol):
    name: str

    def predict(
        self,
        ct_nifti_path: Path,
        output_dir: Path,
        *,
        task: str = "liver_vessels",
        device: str = "auto",
    ) -> ModelPredictionResult: ...


def _recalibrate_mask_to_reference_ct(
    raw_mask_path: Path,
    ref_ct_img: nib.Nifti1Image,
    out_path: Path,
    *,
    binary: bool = True,
) -> int:
    """Validate shape against reference CT and rewrite with exact calibrated mm sform/qform."""
    mask_img = nib.load(str(raw_mask_path))
    data = np.asarray(mask_img.dataobj)
    if data.ndim > 3:
        data = np.squeeze(data)
    if data.shape != ref_ct_img.shape[:3]:
        raise ValueError(
            f"Predicted mask shape {data.shape} does not match CT shape {ref_ct_img.shape[:3]}."
        )
    if binary:
        arr = (data > 0).astype(np.uint8)
    else:
        arr = data.astype(np.uint8)
    voxel_count = int(np.count_nonzero(arr))

    affine = np.asarray(ref_ct_img.affine, dtype=np.float64)
    out_img = nib.Nifti1Image(np.ascontiguousarray(arr), affine)
    out_img.header.set_xyzt_units(xyz="mm")
    out_img.set_sform(affine, code=1)
    lin = affine[:3, :3]
    norms = np.linalg.norm(lin, axis=0)
    if np.all(norms > 0) and np.max(np.abs((lin / norms).T @ (lin / norms) - np.eye(3))) < 1e-4:
        out_img.set_qform(affine, code=1)
    else:
        out_img.set_qform(affine, code=0)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    nib.save(out_img, str(out_path))
    return voxel_count


def _detect_torch_device(requested: str) -> str:
    if requested != "auto":
        return requested
    try:
        import torch  # type: ignore[import-not-found]

        return "gpu" if torch.cuda.is_available() else "cpu"
    except ImportError:
        return "cpu"


class TotalSegmentatorPredictor:
    """Real GPU/CPU TotalSegmentator adapter supporting liver, liver_vessels (tumor+vessels), and liver_segments."""

    name = "totalsegmentator"

    def predict(
        self,
        ct_nifti_path: Path,
        output_dir: Path,
        *,
        task: str = "liver_vessels",
        device: str = "auto",
    ) -> ModelPredictionResult:
        try:
            from totalsegmentator.python_api import totalsegmentator  # type: ignore[import-not-found]
        except ImportError as exc:
            raise RuntimeError(
                "TotalSegmentator is not installed in this uv environment. "
                "Install the optional AI extra first: "
                "`uv sync --directory examples/liver-ai-workbench --extra ai`"
            ) from exc

        t0 = time.perf_counter()
        resolved_device = _detect_torch_device(device)
        ref_ct_img = nib.load(str(ct_nifti_path))
        output_dir.mkdir(parents=True, exist_ok=True)

        requested_tasks: list[str]
        if task == "liver_full":
            requested_tasks = ["liver_fast", "liver_vessels", "liver_segments"]
        elif task == "liver_and_lesions":
            requested_tasks = ["liver_fast", "liver_vessels"]
        else:
            requested_tasks = [task]

        masks: list[PredictedMaskSpec] = []
        seg_num = 1
        raw_root = output_dir / "_totalseg_raw"
        raw_root.mkdir(parents=True, exist_ok=True)

        # Avoid noisy Windows multiprocessing issues inside nnU-Net when invoked from servers
        os.environ.setdefault("OMP_NUM_THREADS", "4")

        for sub_task in requested_tasks:
            sub_dir = raw_root / sub_task
            sub_dir.mkdir(parents=True, exist_ok=True)

            if sub_task == "liver_fast":
                totalsegmentator(
                    input=str(ct_nifti_path),
                    output=str(sub_dir),
                    task="total",
                    fast=True,
                    roi_subset=["liver"],
                    device=resolved_device,
                    nr_thr_resamp=1,
                    nr_thr_saving=1,
                    quiet=False,
                )
                src = sub_dir / "liver.nii.gz"
                if src.is_file():
                    dst = output_dir / "pred_liver.nii.gz"
                    vox = _recalibrate_mask_to_reference_ct(src, ref_ct_img, dst, binary=True)
                    masks.append(
                        PredictedMaskSpec(
                            segment_id="pred-liver",
                            segment_number=seg_num,
                            label="AI Liver",
                            role="liver",
                            color_rgb=(211, 114, 81),
                            default_opacity_3d=0.23,
                            default_visible_3d=True,
                            nifti_path=dst,
                            voxel_count=vox,
                        )
                    )
                    seg_num += 1

            elif sub_task == "liver_vessels":
                totalsegmentator(
                    input=str(ct_nifti_path),
                    output=str(sub_dir),
                    task="liver_vessels",
                    device=resolved_device,
                    nr_thr_resamp=1,
                    nr_thr_saving=1,
                    quiet=False,
                )
                for fname, seg_id, label, role, color in [
                    ("liver_vessels.nii.gz", "pred-vessels", "AI Liver Vessels", "vessels", (74, 166, 255)),
                    ("liver_tumor.nii.gz", "pred-tumor", "AI Liver Tumor", "tumor", (255, 202, 64)),
                ]:
                    src = sub_dir / fname
                    if src.is_file():
                        dst = output_dir / f"{seg_id.replace('-', '_')}.nii.gz"
                        vox = _recalibrate_mask_to_reference_ct(src, ref_ct_img, dst, binary=True)
                        masks.append(
                            PredictedMaskSpec(
                                segment_id=seg_id,
                                segment_number=seg_num,
                                label=label,
                                role=role,
                                color_rgb=color,
                                default_opacity_3d=1.0,
                                default_visible_3d=True,
                                nifti_path=dst,
                                voxel_count=vox,
                            )
                        )
                        seg_num += 1

            elif sub_task == "liver_segments":
                totalsegmentator(
                    input=str(ct_nifti_path),
                    output=str(sub_dir),
                    task="liver_segments",
                    device=resolved_device,
                    nr_thr_resamp=1,
                    nr_thr_saving=1,
                    quiet=False,
                )
                seg_palette = [
                    (125, 211, 252),
                    (56, 189, 248),
                    (52, 211, 153),
                    (163, 230, 53),
                    (250, 204, 21),
                    (251, 146, 60),
                    (248, 113, 113),
                    (192, 132, 252),
                ]
                for s_idx in range(1, 9):
                    src = sub_dir / f"liver_segment_{s_idx}.nii.gz"
                    if src.is_file():
                        dst = output_dir / f"pred_segment_{s_idx}.nii.gz"
                        vox = _recalibrate_mask_to_reference_ct(src, ref_ct_img, dst, binary=True)
                        masks.append(
                            PredictedMaskSpec(
                                segment_id=f"pred-s{s_idx}",
                                segment_number=seg_num,
                                label=f"Couinaud S{s_idx}",
                                role="couinaud",
                                color_rgb=seg_palette[s_idx - 1],
                                default_opacity_3d=0.45,
                                default_visible_3d=False,
                                nifti_path=dst,
                                voxel_count=vox,
                            )
                        )
                        seg_num += 1
            elif sub_task == "lung_nodules":
                totalsegmentator(
                    input=str(ct_nifti_path),
                    output=str(sub_dir),
                    task="lung_nodules",
                    device=resolved_device,
                    nr_thr_resamp=1,
                    nr_thr_saving=1,
                    quiet=False,
                )
                for fname, seg_id, label, role, color, opacity in [
                    ("lung.nii.gz", "pred-lung", "AI Lung", "liver", (125, 211, 252), 0.18),
                    ("lung_nodules.nii.gz", "pred-lung-nodules", "AI Lung Nodules", "tumor", (255, 107, 107), 1.0),
                ]:
                    src = sub_dir / fname
                    if src.is_file():
                        dst = output_dir / f"{seg_id.replace('-', '_')}.nii.gz"
                        vox = _recalibrate_mask_to_reference_ct(src, ref_ct_img, dst, binary=True)
                        masks.append(
                            PredictedMaskSpec(
                                segment_id=seg_id,
                                segment_number=seg_num,
                                label=label,
                                role=role,
                                color_rgb=color,
                                default_opacity_3d=opacity,
                                default_visible_3d=True,
                                nifti_path=dst,
                                voxel_count=vox,
                            )
                        )
                        seg_num += 1
            elif sub_task == "total_fast":
                roi_specs = [
                    ("liver", "pred-liver", "AI Liver", "liver", (211, 114, 81), 0.30),
                    ("spleen", "pred-spleen", "AI Spleen", "liver", (168, 85, 247), 0.45),
                    ("kidney_left", "pred-kidney-l", "AI Left Kidney", "liver", (56, 189, 248), 0.55),
                    ("kidney_right", "pred-kidney-r", "AI Right Kidney", "liver", (14, 165, 233), 0.55),
                    ("pancreas", "pred-pancreas", "AI Pancreas", "liver", (250, 204, 21), 0.65),
                    ("aorta", "pred-aorta", "AI Aorta", "vessels", (239, 68, 68), 0.90),
                    ("stomach", "pred-stomach", "AI Stomach", "liver", (52, 211, 153), 0.35),
                ]
                totalsegmentator(
                    input=str(ct_nifti_path),
                    output=str(sub_dir),
                    task="total",
                    fast=True,
                    roi_subset=[r[0] for r in roi_specs],
                    device=resolved_device,
                    nr_thr_resamp=1,
                    nr_thr_saving=1,
                    quiet=False,
                )
                for organ_key, seg_id, label, role, color, opacity in roi_specs:
                    src = sub_dir / f"{organ_key}.nii.gz"
                    if src.is_file():
                        dst = output_dir / f"{seg_id.replace('-', '_')}.nii.gz"
                        vox = _recalibrate_mask_to_reference_ct(src, ref_ct_img, dst, binary=True)
                        masks.append(
                            PredictedMaskSpec(
                                segment_id=seg_id,
                                segment_number=seg_num,
                                label=label,
                                role=role,
                                color_rgb=color,
                                default_opacity_3d=opacity,
                                default_visible_3d=True,
                                nifti_path=dst,
                                voxel_count=vox,
                            )
                        )
                        seg_num += 1
            else:
                raise ValueError(
                    f"Unsupported TotalSegmentator task '{sub_task}'. "
                    "Use one of: liver_fast, liver_vessels, liver_segments, liver_and_lesions, liver_full, lung_nodules, total_fast."
                )

        try:
            from importlib.metadata import version as pkg_version

            ts_ver = pkg_version("TotalSegmentator")
        except Exception:
            ts_ver = "installed"

        return ModelPredictionResult(
            model_name="TotalSegmentator",
            model_version=ts_ver,
            task=task,
            device=resolved_device,
            elapsed_seconds=round(time.perf_counter() - t0, 2),
            masks=masks,
            metadata={"subTasks": requested_tasks},
        )


class AtlasReplayPredictor:
    """Zero-GPU predictor that replays Liver Atlas precomputed TotalSegmentator outputs on an atlas case."""

    name = "atlas-replay"

    def __init__(self, atlas_case: AtlasCaseData) -> None:
        self._case = atlas_case

    def predict(
        self,
        ct_nifti_path: Path,
        output_dir: Path,
        *,
        task: str = "liver_full",
        device: str = "cpu",
    ) -> ModelPredictionResult:
        t0 = time.perf_counter()
        output_dir.mkdir(parents=True, exist_ok=True)
        case = self._case
        specs: list[tuple[str, str, str, tuple[int, int, int], float, bool, np.ndarray]] = [
            ("pred-liver", "AI Liver", "liver", (211, 114, 81), 0.23, True, case.pred_liver),
            ("pred-vessels", "AI Vessels", "vessels", (74, 166, 255), 0.95, True, case.pred_vessels),
            ("pred-tumor", "AI Tumor", "tumor", (255, 202, 64), 1.0, True, case.pred_tumor),
        ]
        if task in ("liver_full", "liver_segments") and case.has_couinaud_segments:
            seg_palette = [
                (125, 211, 252),
                (56, 189, 248),
                (52, 211, 153),
                (163, 230, 53),
                (250, 204, 21),
                (251, 146, 60),
                (248, 113, 113),
                (192, 132, 252),
            ]
            couinaud = case.couinaud_adjusted_zyx
            for s_idx in range(1, 9):
                specs.append(
                    (
                        f"pred-s{s_idx}",
                        f"Couinaud S{s_idx}",
                        "couinaud",
                        seg_palette[s_idx - 1],
                        0.45,
                        False,
                        couinaud == s_idx,
                    )
                )

        masks: list[PredictedMaskSpec] = []
        for idx, (seg_id, label, role, color, opacity, visible, mask_bool) in enumerate(specs, start=1):
            vox = int(np.count_nonzero(mask_bool))
            if vox == 0:
                continue
            out_path = output_dir / f"{seg_id.replace('-', '_')}.nii.gz"
            write_nifti_from_zyx(mask_bool.astype(np.uint8), case.voxel_to_world_lps, out_path, dtype=np.uint8)
            masks.append(
                PredictedMaskSpec(
                    segment_id=seg_id,
                    segment_number=idx,
                    label=label,
                    role=role,
                    color_rgb=color,
                    default_opacity_3d=opacity,
                    default_visible_3d=visible,
                    nifti_path=out_path,
                    voxel_count=vox,
                )
            )

        return ModelPredictionResult(
            model_name="TotalSegmentator (Liver Atlas Replay)",
            model_version="2.14.0-replay",
            task=task,
            device="cpu",
            elapsed_seconds=round(time.perf_counter() - t0, 3),
            masks=masks,
            metadata={"caseId": case.case_id},
        )


class SyntheticHeuristicPredictor:
    """Fast CPU-only HU threshold predictor for zero-GPU smoke testing of the end-to-end pipeline."""

    name = "heuristic-smoke"

    def predict(
        self,
        ct_nifti_path: Path,
        output_dir: Path,
        *,
        task: str = "liver_vessels",
        device: str = "cpu",
    ) -> ModelPredictionResult:
        t0 = time.perf_counter()
        output_dir.mkdir(parents=True, exist_ok=True)
        ct_zyx, affine_lps = read_nifti_as_zyx(ct_nifti_path)
        liver = (ct_zyx >= 30) & (ct_zyx <= 180)
        vessels = (ct_zyx >= 181) & (ct_zyx <= 350)
        tumor = (ct_zyx >= -20) & (ct_zyx < 30)

        masks: list[PredictedMaskSpec] = []
        for idx, (seg_id, label, role, color, opacity, arr) in enumerate(
            [
                ("pred-liver", "Heuristic Liver", "liver", (211, 114, 81), 0.23, liver),
                ("pred-vessels", "Heuristic Vessels", "vessels", (74, 166, 255), 0.95, vessels),
                ("pred-tumor", "Heuristic Lesion", "tumor", (255, 202, 64), 1.0, tumor),
            ],
            start=1,
        ):
            vox = int(np.count_nonzero(arr))
            if vox == 0:
                continue
            dst = output_dir / f"{seg_id.replace('-', '_')}.nii.gz"
            write_nifti_from_zyx(arr.astype(np.uint8), affine_lps, dst, dtype=np.uint8)
            masks.append(
                PredictedMaskSpec(
                    segment_id=seg_id,
                    segment_number=idx,
                    label=label,
                    role=role,
                    color_rgb=color,
                    default_opacity_3d=opacity,
                    default_visible_3d=True,
                    nifti_path=dst,
                    voxel_count=vox,
                )
            )
        return ModelPredictionResult(
            model_name="HeuristicSmokePredictor",
            model_version="0.1.0",
            task=task,
            device="cpu",
            elapsed_seconds=round(time.perf_counter() - t0, 3),
            masks=masks,
            metadata={"warning": "Synthetic HU threshold smoke predictor, not a trained ML model."},
        )


class HttpModelPredictor:
    """Remote GPU inference adapter: POST a NIfTI CT to an external model server and receive calibrated masks."""

    name = "http"

    def __init__(self, endpoint_url: str, *, timeout_s: float = 600.0) -> None:
        self._endpoint = endpoint_url.rstrip("/")
        self._timeout_s = timeout_s

    def predict(
        self,
        ct_nifti_path: Path,
        output_dir: Path,
        *,
        task: str = "liver_vessels",
        device: str = "auto",
    ) -> ModelPredictionResult:
        t0 = time.perf_counter()
        output_dir.mkdir(parents=True, exist_ok=True)
        ref_ct_img = nib.load(str(ct_nifti_path))

        with httpx.Client(timeout=self._timeout_s) as client:
            with ct_nifti_path.open("rb") as fh:
                resp = client.post(
                    f"{self._endpoint}/v1/predict/raw",
                    params={"task": task, "device": device},
                    files={"ct": (ct_nifti_path.name, fh, "application/gzip")},
                )
            resp.raise_for_status()
            body = resp.json()

            masks: list[PredictedMaskSpec] = []
            for item in body.get("masks", []):
                download_url = item["downloadUrl"]
                if download_url.startswith("/"):
                    download_url = f"{self._endpoint}{download_url}"
                raw_resp = client.get(download_url)
                raw_resp.raise_for_status()
                with tempfile.NamedTemporaryFile(suffix=".nii.gz", delete=False) as tmp:
                    tmp.write(raw_resp.content)
                    tmp_path = Path(tmp.name)
                try:
                    dst = output_dir / f"{item['segmentId'].replace('-', '_')}.nii.gz"
                    vox = _recalibrate_mask_to_reference_ct(tmp_path, ref_ct_img, dst, binary=True)
                finally:
                    tmp_path.unlink(missing_ok=True)
                masks.append(
                    PredictedMaskSpec(
                        segment_id=item["segmentId"],
                        segment_number=int(item["segmentNumber"]),
                        label=item["label"],
                        role=item.get("role", "tumor"),
                        color_rgb=tuple(int(c) for c in item.get("colorRgb", [255, 202, 64])),  # type: ignore[arg-type]
                        default_opacity_3d=float(item.get("defaultOpacity3D", 1.0)),
                        default_visible_3d=bool(item.get("defaultVisible3D", True)),
                        nifti_path=dst,
                        voxel_count=vox,
                    )
                )

        return ModelPredictionResult(
            model_name=str(body.get("modelName", "RemoteHttpModel")),
            model_version=str(body.get("modelVersion", "1.0.0")),
            task=task,
            device=str(body.get("device", device)),
            elapsed_seconds=round(time.perf_counter() - t0, 2),
            masks=masks,
            metadata={"endpoint": self._endpoint},
        )


def create_predictor(
    backend: str,
    *,
    atlas_path: str | Path | None = None,
    atlas_case_id: str = "case01",
    endpoint_url: str | None = None,
) -> ModelPredictor:
    key = backend.strip().lower()
    if key == "totalsegmentator":
        return TotalSegmentatorPredictor()
    if key == "heuristic-smoke":
        return SyntheticHeuristicPredictor()
    if key == "atlas-replay":
        if atlas_path is None:
            raise ValueError("--atlas-path is required when backend='atlas-replay'.")
        return AtlasReplayPredictor(load_atlas_case(atlas_path, atlas_case_id))
    if key == "http":
        if not endpoint_url:
            raise ValueError("--model-endpoint is required when backend='http'.")
        return HttpModelPredictor(endpoint_url)
    raise ValueError(
        f"Unknown model backend '{backend}'. "
        "Choose one of: totalsegmentator, atlas-replay, heuristic-smoke, http."
    )
