"""Managed specialized medical AI inference adapter (Phase 2 / B5).

Decoupled from `examples/` and governed exclusively by Medical Spatial Core:
- Reads a Core-exported raw binary volume + JSON metadata manifest (ZYX x-fastest).
- Supports:
  * `heuristic-smoke`: Zero-GPU deterministic NumPy predictor for fast smoke/CI tests
    and legal 0-voxel empty prediction verification (e.g. case0007 with 0 lesions).
  * `totalsegmentator`: Real PyTorch/TotalSegmentator GPU/CPU inference covering
    Dataset 008 (`liver_vessels`), Dataset 591 (`liver_lesions`), Dataset 297
    (`liver_fast`, `total_fast`), Dataset 570 (`liver_segments`), and Dataset 913
    (`lung_nodules`), with structured CUDA OOM detection (`CUDA_OOM`).
- Writes strictly binary `{0, 1}` uint8 raw-u8 masks (or records legal `empty: true`
  when voxelCount == 0 — NEVER crashing on empty predictions!) and prints structured
  JSONL progress + a single `__AI_RESULT__:<json>` summary to stdout.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np

DTYPE_MAP: dict[str, np.dtype[Any]] = {
    "int16": np.dtype("<i2"),
    "uint16": np.dtype("<u2"),
    "float32": np.dtype("<f4"),
    "uint8": np.dtype("<u1"),
}

RESULT_PREFIX = "__AI_RESULT__:"
ERROR_PREFIX = "__AI_ERROR__:"


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconf = getattr(stream, "reconfigure", None)
        if callable(reconf):
            try:
                reconf(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _emit_progress(percent: int, phase: str, message: str) -> None:
    print(
        json.dumps(
            {
                "type": "progress",
                "percent": max(0, min(100, int(percent))),
                "phase": phase,
                "message": message,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )


def _emit_error(code: str, message: str, *, details: dict[str, Any] | None = None) -> None:
    payload: dict[str, Any] = {"code": code, "message": message}
    if details:
        payload["details"] = details
    print(ERROR_PREFIX + json.dumps(payload, ensure_ascii=False), flush=True)


def _is_cuda_oom_error(exc: BaseException) -> bool:
    text = f"{type(exc).__name__}: {exc}".lower()
    return (
        "out of memory" in text
        and ("cuda" in text or "gpu" in text or "cublas" in text or "cudnn" in text)
    ) or "cudaerrormemoryallocation" in text


def _load_calibrated_volume_zyx(manifest: dict[str, Any]) -> np.ndarray:
    dims_xyz = [int(v) for v in manifest["dimensionsXYZ"]]
    nx, ny, nz = dims_xyz
    dtype_name = str(manifest["dtype"])
    np_dtype = DTYPE_MAP.get(dtype_name)
    if np_dtype is None:
        raise ValueError(f"Unsupported volume dtype '{dtype_name}'.")

    raw_path = Path(manifest["volumePath"])
    raw_bytes = raw_path.read_bytes()
    expected = nx * ny * nz * int(np_dtype.itemsize)
    if len(raw_bytes) != expected:
        raise ValueError(
            f"Volume binary byte length ({len(raw_bytes)}) does not match dimensionsXYZ {dims_xyz}."
        )
    arr = np.frombuffer(raw_bytes, dtype=np_dtype).reshape((nz, ny, nx)).astype(np.float32)

    slope = manifest.get("rescaleSlope")
    intercept = manifest.get("rescaleIntercept")
    slice_rescale = manifest.get("sliceRescale")
    if isinstance(slice_rescale, list) and len(slice_rescale) == nz:
        for item in slice_rescale:
            z = int(item["zIndex"])
            s = float(item["slope"])
            b = float(item["intercept"])
            arr[z] = arr[z] * s + b
    else:
        s = float(slope) if slope is not None else 1.0
        b = float(intercept) if intercept is not None else 0.0
        if s != 1.0 or b != 0.0:
            arr = arr * s + b
    return arr


def _write_mask_entry(
    output_dir: Path,
    *,
    segment_id: str,
    segment_number: int,
    label: str,
    mask_bool: np.ndarray,
    dims_xyz: list[int],
) -> dict[str, Any]:
    vox = int(np.count_nonzero(mask_bool))
    if vox == 0:
        return {
            "segmentId": segment_id,
            "segmentNumber": segment_number,
            "label": label,
            "empty": True,
            "voxelCount": 0,
            "fileName": None,
            "sha256": None,
            "byteLength": 0,
            "dimensionsXYZ": dims_xyz,
            "offsetIjk": [0, 0, 0],
        }
    u8 = np.ascontiguousarray(mask_bool.astype(np.uint8))
    raw = u8.tobytes(order="C")
    file_name = f"mask-{segment_id}.u8.bin"
    out_path = output_dir / file_name
    out_path.write_bytes(raw)
    return {
        "segmentId": segment_id,
        "segmentNumber": segment_number,
        "label": label,
        "empty": False,
        "voxelCount": vox,
        "fileName": file_name,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "byteLength": len(raw),
        "dimensionsXYZ": dims_xyz,
        "offsetIjk": [0, 0, 0],
    }


def _upsample_coarse_bool(
    coarse: np.ndarray,
    *,
    target_shape: tuple[int, int, int],
    block: int,
) -> np.ndarray:
    up = np.repeat(np.repeat(np.repeat(coarse, block, axis=0), block, axis=1), block, axis=2)
    out = np.zeros(target_shape, dtype=bool)
    tz, ty, tx = target_shape
    cz, cy, cx = min(tz, up.shape[0]), min(ty, up.shape[1]), min(tx, up.shape[2])
    out[:cz, :cy, :cx] = up[:cz, :cy, :cx]
    return out


def _denoise_coarse_lung_and_nodules(ct_zyx: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Fast pure-NumPy 3D clinical chest CT denoiser for heuristic-smoke lung & intra-lung foci."""
    nz, ny, nx = ct_zyx.shape
    block = 4
    cz, cy, cx = nz // block, ny // block, nx // block
    trimmed = ct_zyx[: cz * block, : cy * block, : cx * block]
    coarse_ct = trimmed.reshape(cz, block, cy, block, cx, block).mean(axis=(1, 3, 5))

    # Patient torso interior mask excludes outer air & CT table foam along both X and Y
    tissue = coarse_ct > -300.0
    left_ok = np.maximum.accumulate(tissue, axis=2)
    right_ok = np.maximum.accumulate(tissue[:, :, ::-1], axis=2)[:, :, ::-1]
    top_ok = np.maximum.accumulate(tissue, axis=1)
    bot_ok = np.maximum.accumulate(tissue[:, ::-1, :], axis=1)[:, ::-1, :]
    body = left_ok & right_ok & top_ok & bot_ok

    # Erode 1 coarse voxel (~3 mm) from outer body contour so skin-air rim is excluded
    body_pad = np.pad(body, 1, mode="constant", constant_values=False)
    body_inner = (
        body
        & body_pad[1:-1, 1:-1, :-2]
        & body_pad[1:-1, 1:-1, 2:]
        & body_pad[1:-1, :-2, 1:-1]
        & body_pad[1:-1, 2:, 1:-1]
    )

    lung_raw = body_inner & (coarse_ct >= -950.0) & (coarse_ct <= -380.0)
    lp = np.pad(lung_raw.astype(np.uint8), 1, mode="constant", constant_values=0)
    neigh6 = (
        lp[1:-1, 1:-1, 1:-1]
        + lp[:-2, 1:-1, 1:-1]
        + lp[2:, 1:-1, 1:-1]
        + lp[1:-1, :-2, 1:-1]
        + lp[1:-1, 2:, 1:-1]
        + lp[1:-1, 1:-1, :-2]
        + lp[1:-1, 1:-1, 2:]
    )
    lung_coarse = neigh6 >= 4

    # Intra-lung focal soft-tissue candidates: enclosed inside lung parenchyma (excludes chest-wall fat)
    lp2 = np.pad(lung_coarse.astype(np.uint8), 1, mode="constant", constant_values=0)
    lung_3x3x3 = np.zeros_like(lung_coarse, dtype=np.uint8)
    for dz in range(3):
        for dy in range(3):
            for dx in range(3):
                lung_3x3x3 += lp2[dz : dz + cz, dy : dy + cy, dx : dx + cx]
    nodule_coarse = (~lung_coarse) & body_inner & (lung_3x3x3 >= 12) & (coarse_ct >= -250.0) & (coarse_ct <= 180.0)

    lung_full = _upsample_coarse_bool(lung_coarse, target_shape=(nz, ny, nx), block=block)
    nodule_full = _upsample_coarse_bool(nodule_coarse, target_shape=(nz, ny, nx), block=block)
    return lung_full, nodule_full


def _run_heuristic_smoke(
    ct_zyx: np.ndarray,
    *,
    model_id: str,
    dims_xyz: list[int],
    output_dir: Path,
) -> tuple[list[dict[str, Any]], str, str]:
    """Deterministic zero-GPU predictor producing real multi-segment masks & legal empty masks."""
    _emit_progress(45, "inferring", f"Running deterministic heuristic-smoke model ({model_id})...")

    liver = (ct_zyx >= 30.0) & (ct_zyx <= 180.0)
    vessels = (ct_zyx >= 181.0) & (ct_zyx <= 350.0)
    # Typical hypodense focal liver lesion window; volumes without voxels in [-20, 29.9] produce legal 0-voxel empty lesion mask!
    lesion = (ct_zyx >= -20.0) & (ct_zyx < 30.0)
    nx_dim, ny_dim, nz_dim = dims_xyz
    is_clinical_scale = nx_dim >= 128 and ny_dim >= 128 and nz_dim >= 64
    if model_id == "lung_nodules" and is_clinical_scale:
        lung, nodule = _denoise_coarse_lung_and_nodules(ct_zyx)
    else:
        lung = (ct_zyx >= -900.0) & (ct_zyx <= -400.0)
        nodule = (ct_zyx >= -150.0) & (ct_zyx <= 10.0)
    if model_id == "total_fast" and is_clinical_scale:
        nz, ny, nx = ct_zyx.shape
        block = 4
        cz, cy, cx = nz // block, ny // block, nx // block
        coarse_ct = ct_zyx[: cz * block, : cy * block, : cx * block].reshape(
            cz, block, cy, block, cx, block
        ).mean(axis=(1, 3, 5))
        liver = _upsample_coarse_bool((coarse_ct >= 35.0) & (coarse_ct <= 120.0), target_shape=(nz, ny, nx), block=block)
        vessels = _upsample_coarse_bool((coarse_ct >= 180.0) & (coarse_ct <= 450.0), target_shape=(nz, ny, nx), block=block)
        lesion = _upsample_coarse_bool((coarse_ct >= -20.0) & (coarse_ct < 35.0), target_shape=(nz, ny, nx), block=block)

    specs: list[tuple[str, int, str, np.ndarray]]
    if model_id == "liver_lesions":
        specs = [("pred-liver-lesions", 1, "AI Liver Lesions (591)", lesion)]
    elif model_id == "liver_vessels":
        specs = [
            ("pred-vessels", 1, "AI Liver Vessels", vessels),
            ("pred-tumor", 2, "AI Liver Tumor", lesion),
        ]
    elif model_id == "liver_fast":
        specs = [
            ("pred-liver", 1, "AI Liver", liver),
            ("pred-vessels", 2, "AI Liver Vessels", vessels),
            ("pred-tumor", 3, "AI Liver Tumor", lesion),
        ]
    elif model_id == "liver_segments":
        nz, ny, nx = ct_zyx.shape
        mid_x = max(1, nx // 2)
        mid_y = max(1, ny // 2)
        mid_z = max(1, nz // 2)
        specs = [
            ("pred-liver", 1, "AI Liver", liver),
            ("pred-vessels", 2, "AI Liver Vessels", vessels),
            ("pred-tumor", 3, "AI Liver Tumor", lesion),
        ]
        # Partition liver into 8 deterministic octants representing Couinaud S1..S8
        zz, yy, xx = np.ogrid[:nz, :ny, :nx]
        seg_num = 4
        for s_idx, cond in enumerate(
            [
                (xx < mid_x) & (yy < mid_y) & (zz < mid_z),
                (xx >= mid_x) & (yy < mid_y) & (zz < mid_z),
                (xx < mid_x) & (yy >= mid_y) & (zz < mid_z),
                (xx >= mid_x) & (yy >= mid_y) & (zz < mid_z),
                (xx < mid_x) & (yy < mid_y) & (zz >= mid_z),
                (xx >= mid_x) & (yy < mid_y) & (zz >= mid_z),
                (xx < mid_x) & (yy >= mid_y) & (zz >= mid_z),
                (xx >= mid_x) & (yy >= mid_y) & (zz >= mid_z),
            ],
            start=1,
        ):
            specs.append((f"pred-s{s_idx}", seg_num, f"Couinaud S{s_idx}", liver & cond))
            seg_num += 1
    elif model_id == "lung_nodules":
        specs = [
            ("pred-lung", 1, "AI Lung", lung),
            ("pred-lung-nodules", 2, "AI Lung Nodules (913)", nodule),
        ]
    else:
        specs = [
            ("pred-liver", 1, "AI Liver", liver),
            ("pred-vessels", 2, "AI Vessels", vessels),
            ("pred-tumor", 3, "AI Lesion", lesion),
        ]

    entries: list[dict[str, Any]] = []
    for seg_id, seg_num, label, mask_bool in specs:
        entries.append(
            _write_mask_entry(
                output_dir,
                segment_id=seg_id,
                segment_number=seg_num,
                label=label,
                mask_bool=mask_bool,
                dims_xyz=dims_xyz,
            )
        )
    return entries, "heuristic-smoke", "1.0.0"


def _lps_affine_to_ras(lps_mat: np.ndarray) -> np.ndarray:
    ras = lps_mat.copy()
    ras[0, :] *= -1.0
    ras[1, :] *= -1.0
    return ras


def _run_totalsegmentator(
    ct_zyx: np.ndarray,
    *,
    manifest: dict[str, Any],
    model_id: str,
    device: str,
    dims_xyz: list[int],
    output_dir: Path,
) -> tuple[list[dict[str, Any]], str, str]:
    try:
        import nibabel as nib  # type: ignore[import-not-found]
        from totalsegmentator.python_api import totalsegmentator  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "TotalSegmentator is not installed in this Python environment. "
            "Install optional AI dependencies or run with backend='heuristic-smoke'."
        ) from exc

    resolved_device = device
    if resolved_device == "auto":
        try:
            import torch  # type: ignore[import-not-found]

            resolved_device = "gpu" if torch.cuda.is_available() else "cpu"
        except ImportError:
            resolved_device = "cpu"

    os.environ.setdefault("OMP_NUM_THREADS", "4")
    voxel_to_world = np.asarray(manifest["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    ras_affine = _lps_affine_to_ras(voxel_to_world)
    ct_xyz = np.transpose(ct_zyx, (2, 1, 0))

    with tempfile.TemporaryDirectory(prefix="ms_ts_run_") as tmp:
        tmp_dir = Path(tmp)
        ct_nii_path = tmp_dir / "input_ct.nii.gz"
        img = nib.Nifti1Image(np.ascontiguousarray(ct_xyz, dtype=np.float32), ras_affine)
        img.header.set_xyzt_units(xyz="mm")
        img.set_sform(ras_affine, code=1)
        nib.save(img, str(ct_nii_path))

        task_plan: list[tuple[str, dict[str, Any], list[tuple[str, str, str]]]] = []
        if model_id == "liver_lesions":
            task_plan.append(
                (
                    "liver_lesions",
                    {"task": "liver_lesions"},
                    [("liver_lesions.nii.gz", "pred-liver-lesions", "AI Liver Lesions (591)")],
                )
            )
        elif model_id == "liver_vessels":
            task_plan.append(
                (
                    "liver_vessels",
                    {"task": "liver_vessels"},
                    [
                        ("liver_vessels.nii.gz", "pred-vessels", "AI Liver Vessels"),
                        ("liver_tumor.nii.gz", "pred-tumor", "AI Liver Tumor"),
                    ],
                )
            )
        elif model_id == "liver_fast":
            task_plan.append(
                (
                    "total_liver",
                    {"task": "total", "fast": True, "roi_subset": ["liver"]},
                    [("liver.nii.gz", "pred-liver", "AI Liver")],
                )
            )
            task_plan.append(
                (
                    "liver_vessels",
                    {"task": "liver_vessels"},
                    [
                        ("liver_vessels.nii.gz", "pred-vessels", "AI Liver Vessels"),
                        ("liver_tumor.nii.gz", "pred-tumor", "AI Liver Tumor"),
                    ],
                )
            )
        elif model_id == "liver_segments":
            task_plan.append(
                (
                    "total_liver",
                    {"task": "total", "fast": True, "roi_subset": ["liver"]},
                    [("liver.nii.gz", "pred-liver", "AI Liver")],
                )
            )
            task_plan.append(
                (
                    "liver_vessels",
                    {"task": "liver_vessels"},
                    [
                        ("liver_vessels.nii.gz", "pred-vessels", "AI Liver Vessels"),
                        ("liver_tumor.nii.gz", "pred-tumor", "AI Liver Tumor"),
                    ],
                )
            )
            task_plan.append(
                (
                    "liver_segments",
                    {"task": "liver_segments"},
                    [
                        (f"liver_segment_{i}.nii.gz", f"pred-s{i}", f"Couinaud S{i}")
                        for i in range(1, 9)
                    ],
                )
            )
        elif model_id == "lung_nodules":
            task_plan.append(
                (
                    "lung_nodules",
                    {"task": "lung_nodules"},
                    [
                        ("lung.nii.gz", "pred-lung", "AI Lung"),
                        ("lung_nodules.nii.gz", "pred-lung-nodules", "AI Lung Nodules (913)"),
                    ],
                )
            )
        else:
            task_plan.append(
                (
                    "total_fast",
                    {
                        "task": "total",
                        "fast": True,
                        "roi_subset": [
                            "liver",
                            "spleen",
                            "kidney_left",
                            "kidney_right",
                            "pancreas",
                            "aorta",
                            "stomach",
                        ],
                    },
                    [
                        ("liver.nii.gz", "pred-liver", "AI Liver"),
                        ("spleen.nii.gz", "pred-spleen", "AI Spleen"),
                        ("kidney_left.nii.gz", "pred-kidney-l", "AI Left Kidney"),
                        ("kidney_right.nii.gz", "pred-kidney-r", "AI Right Kidney"),
                        ("pancreas.nii.gz", "pred-pancreas", "AI Pancreas"),
                        ("aorta.nii.gz", "pred-aorta", "AI Aorta"),
                        ("stomach.nii.gz", "pred-stomach", "AI Stomach"),
                    ],
                )
            )

        entries: list[dict[str, Any]] = []
        seg_num = 1
        for step_idx, (sub_name, ts_kwargs, expected_files) in enumerate(task_plan):
            pct = 32 + int(40 * step_idx / max(1, len(task_plan)))
            _emit_progress(pct, "inferring", f"Running TotalSegmentator ({sub_name}) on {resolved_device}...")
            sub_out = tmp_dir / sub_name
            sub_out.mkdir(parents=True, exist_ok=True)
            totalsegmentator(
                input=str(ct_nii_path),
                output=str(sub_out),
                device=resolved_device,
                nr_thr_resamp=1,
                nr_thr_saving=1,
                quiet=True,
                **ts_kwargs,
            )
            for fname, seg_id, label in expected_files:
                mask_path = sub_out / fname
                if mask_path.is_file():
                    m_img = nib.load(str(mask_path))
                    m_xyz = np.asarray(m_img.dataobj)
                    if m_xyz.ndim > 3:
                        m_xyz = np.squeeze(m_xyz)
                    mask_zyx = np.transpose(m_xyz > 0, (2, 1, 0))
                    if mask_zyx.shape != ct_zyx.shape:
                        raise ValueError(
                            f"Predicted mask shape {mask_zyx.shape} does not match source volume shape {ct_zyx.shape} for '{fname}'."
                        )
                else:
                    mask_zyx = np.zeros(ct_zyx.shape, dtype=bool)
                entries.append(
                    _write_mask_entry(
                        output_dir,
                        segment_id=seg_id,
                        segment_number=seg_num,
                        label=label,
                        mask_bool=mask_zyx,
                        dims_xyz=dims_xyz,
                    )
                )
                seg_num += 1

    try:
        from importlib.metadata import version as pkg_version

        ts_ver = pkg_version("TotalSegmentator")
    except Exception:
        ts_ver = "installed"
    return entries, resolved_device, ts_ver


def main() -> int:
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, help="Path to JSON input manifest")
    parser.add_argument("--output-dir", required=True, help="Staging directory for output masks")
    args = parser.parse_args()

    t0 = time.perf_counter()
    manifest_path = Path(args.manifest)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        model_id = str(manifest["modelId"])
        backend = str(manifest["backend"])
        device = str(manifest.get("device", "auto"))
        dims_xyz = [int(v) for v in manifest["dimensionsXYZ"]]

        _emit_progress(20, "preparing", "Loading calibrated source volume for AI inference...")
        ct_zyx = _load_calibrated_volume_zyx(manifest)

        if backend == "heuristic-smoke":
            segments, device_used, model_version = _run_heuristic_smoke(
                ct_zyx,
                model_id=model_id,
                dims_xyz=dims_xyz,
                output_dir=output_dir,
            )
            algorithm_name = "MedicalSpatialHeuristicSmoke"
        elif backend == "totalsegmentator":
            segments, device_used, model_version = _run_totalsegmentator(
                ct_zyx,
                manifest=manifest,
                model_id=model_id,
                device=device,
                dims_xyz=dims_xyz,
                output_dir=output_dir,
            )
            algorithm_name = "TotalSegmentator"
        else:
            _emit_error("UNSUPPORTED_OPERATION", f"Unsupported adapter backend '{backend}'.")
            return 2

        non_empty = sum(1 for s in segments if not s["empty"])
        if non_empty == 0:
            prediction_status = "empty"
        elif non_empty < len(segments):
            prediction_status = "partial-empty"
        else:
            prediction_status = "ok"

        weights_sha256 = manifest.get("weightsSha256")
        if not isinstance(weights_sha256, str) or len(weights_sha256) != 64:
            weights_sha256 = None

        duration_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        _emit_progress(
            75,
            "inferring",
            f"Inference finished ({prediction_status}, {non_empty}/{len(segments)} non-empty segments).",
        )
        print(
            RESULT_PREFIX
            + json.dumps(
                {
                    "algorithmName": algorithm_name,
                    "modelId": model_id,
                    "modelVersion": model_version,
                    **({"weightsSha256": weights_sha256} if weights_sha256 else {}),
                    "deviceUsed": device_used,
                    "durationMs": duration_ms,
                    "predictionStatus": prediction_status,
                    "segments": segments,
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        return 0
    except BaseException as exc:
        if _is_cuda_oom_error(exc):
            _emit_error(
                "CUDA_OOM",
                "CUDA GPU ran out of memory during inference.",
                details={"reason": "CUDA_OOM"},
            )
            return 3
        _emit_error("WORKER_FAILED", str(exc)[:300])
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
