"""Runnable uv script: Run local AI segmentation directly on any Core Study volume.

Exports the pinned Core CT volume via public SDK (`fetch_volume_as_nifti`), runs
TotalSegmentator / HTTP / heuristic-smoke prediction, imports the resulting multi-label
masks back into the exact same Core project (`nifti.importMask`), and optionally
reconstructs formal VTK 3D surfaces (`spatial.reconstruct`).
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

from liver_ai_workbench.catalog import load_workbench_config
from liver_ai_workbench.core_bridge import (
    CoreSessionContext,
    DEFAULT_REPO_ROOT,
    SurfaceStylePreset,
    fetch_volume_as_nifti,
    import_masks_to_core,
    reconstruct_segmentation_surfaces,
)
from liver_ai_workbench.models import create_predictor

MODEL_TO_TASK: dict[str, str] = {
    "liver_vessels": "liver_vessels",
    "liver_fast": "liver_and_lesions",
    "liver_segments": "liver_full",
    "lung_nodules": "lung_nodules",
    "total_fast": "total_fast",
}


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconf = getattr(stream, "reconfigure", None)
        if callable(reconf):
            try:
                reconf(encoding="utf-8", errors="replace")
            except Exception:
                pass


def main() -> int:
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-id", required=True)
    parser.add_argument("--volume-id", required=True)
    parser.add_argument("--volume-revision", type=int, default=1)
    parser.add_argument(
        "--model",
        default="liver_vessels",
        choices=["liver_vessels", "liver_fast", "liver_segments", "lung_nodules", "total_fast"],
    )
    parser.add_argument("--display-name", default="")
    parser.add_argument(
        "--backend",
        default="totalsegmentator",
        choices=["totalsegmentator", "heuristic-smoke", "http"],
    )
    parser.add_argument("--device", default="auto", choices=["auto", "gpu", "cpu"])
    parser.add_argument("--auto-reconstruct", default="true", choices=["true", "false"])
    parser.add_argument(
        "--bundles-dir",
        default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-bundles"),
    )
    parser.add_argument(
        "--workspace-dir",
        default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-workspace"),
    )
    args = parser.parse_args()

    bundles_root = Path(args.bundles_dir).expanduser().resolve()
    workspace_dir = Path(args.workspace_dir).expanduser().resolve()
    cfg = load_workbench_config(bundles_root)
    task = MODEL_TO_TASK.get(args.model, "liver_and_lesions")
    auto_reconstruct = args.auto_reconstruct == "true"
    display_name = args.display_name.strip() or args.model

    def progress(pct: int, phase: str, msg: str) -> None:
        print(f"[{pct:3d}%] ({phase}) {msg}", flush=True)

    vol_ref = {"id": args.volume_id, "revision": args.volume_revision}

    with tempfile.TemporaryDirectory(prefix="ms_study_seg_") as tmp:
        tmp_dir = Path(tmp)
        ct_path = tmp_dir / "study_ct.nii.gz"

        with CoreSessionContext(workspace_dir) as core:
            progress(12, "export", f"正在从 Core 导出 CT 影像 {args.volume_id}@{args.volume_revision}…")
            with core.connect(timeout_s=300.0) as client:
                project = client.projects.open(args.project_id)
                fetch_volume_as_nifti(project, vol_ref, ct_path)

                progress(
                    26,
                    "weights",
                    f"检查模型「{display_name}」权重并准备加载至计算设备（{args.device}）…",
                )
                predictor = create_predictor(
                    args.backend,
                    endpoint_url=cfg.get("modelEndpoint") or None,
                )
                pred_res = predictor.predict(
                    ct_path,
                    tmp_dir / "pred",
                    task=task,
                    device=args.device,
                )
                non_empty_count = sum(1 for m in pred_res.masks if m.voxel_count > 0)
                if non_empty_count == 0:
                    raise RuntimeError(
                        f"模型「{display_name}」未在当前 CT 中检测到有效目标结构（全部掩膜体素数为 0）。"
                    )
                progress(
                    70,
                    "import",
                    f"模型推理完成（耗时 {pred_res.elapsed_seconds}s，检出 {non_empty_count} 个有效结构），正在写入 Core…",
                )

                imported = import_masks_to_core(
                    project,
                    vol_ref,
                    pred_res.masks,
                    name=f"AI · {display_name}",
                )
                seg_ref = dict(imported["segmentation"])

                surface_count = 0
                if auto_reconstruct:
                    progress(82, "reconstruct", f"正在通过 Core VTK Worker 重建 {non_empty_count} 个 3D 表面…")
                    presets = {
                        m.segment_id: SurfaceStylePreset(
                            m.segment_id,
                            m.label,
                            "couinaud" if m.role == "couinaud" else "prediction",
                            m.role,
                            m.color_rgb,
                            m.default_opacity_3d,
                            m.default_visible_3d,
                            couinaud_index=(
                                int(m.segment_id.removeprefix("pred-s"))
                                if m.role == "couinaud" and m.segment_id.startswith("pred-s")
                                else None
                            ),
                        )
                        for m in pred_res.masks
                    }
                    surfaces = reconstruct_segmentation_surfaces(
                        project,
                        seg_ref,
                        presets,
                        key_prefix="pred_",
                    )
                    surface_count = len(surfaces)

    result = {
        "projectId": args.project_id,
        "volumeId": args.volume_id,
        "segmentationRef": seg_ref,
        "modelId": args.model,
        "displayName": display_name,
        "backend": args.backend,
        "device": pred_res.device,
        "elapsedSeconds": pred_res.elapsed_seconds,
        "segmentCount": non_empty_count,
        "segments": [
            {
                "segmentId": m.segment_id,
                "label": m.label,
                "voxelCount": m.voxel_count,
            }
            for m in pred_res.masks
            if m.voxel_count > 0
        ],
        "surfaceCount": surface_count,
    }
    progress(
        100,
        "done",
        f"「{display_name}」推理完成（检出 {non_empty_count} 个结构，重建 {surface_count} 个 3D 表面，耗时 {pred_res.elapsed_seconds}s）。",
    )
    print("__CASE_RESULT__:" + json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
