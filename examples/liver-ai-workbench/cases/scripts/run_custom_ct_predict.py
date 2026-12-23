"""Runnable uv case script: Import any local NIfTI CT -> Run AI prediction -> Core VTK 3D reconstruction.

Execute directly or trigger from the Workbench UI:
    uv run --directory examples/liver-ai-workbench python cases/scripts/run_custom_ct_predict.py --ct <path.nii.gz>
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

import numpy as np

from liver_ai_workbench.atlas_io import read_nifti_as_zyx
from liver_ai_workbench.bundle import window_ct_hu_to_u8, write_review_bundle
from liver_ai_workbench.catalog import load_workbench_config
from liver_ai_workbench.core_bridge import (
    CoreSessionContext,
    DEFAULT_REPO_ROOT,
    SurfaceStylePreset,
    ensure_project,
    import_masks_to_core,
    import_volume_nifti_to_core,
    reconstruct_segmentation_surfaces,
)
from liver_ai_workbench.models import create_predictor
from liver_ai_workbench.spatial_analysis import run_full_liver_analysis


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ct", required=True, help="Local calibrated NIfTI CT file (.nii or .nii.gz)")
    parser.add_argument("--backend", default="totalsegmentator", choices=["totalsegmentator", "heuristic-smoke", "http"])
    parser.add_argument("--task", default="liver_and_lesions")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--case-id", default="custom-nifti-ct")
    parser.add_argument("--bundles-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-bundles"))
    parser.add_argument("--workspace-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-workspace"))
    args = parser.parse_args()

    ct_path = Path(args.ct).expanduser().resolve()
    if not ct_path.is_file():
        print(f"ERROR: CT file not found: {ct_path}", file=sys.stderr, flush=True)
        return 2

    bundles_root = Path(args.bundles_dir).expanduser().resolve()
    workspace_dir = Path(args.workspace_dir).expanduser().resolve()
    cfg = load_workbench_config(bundles_root)

    def progress(pct: int, phase: str, msg: str) -> None:
        print(f"[{pct:3d}%] ({phase}) {msg}", flush=True)

    progress(10, "read", f"Reading local CT volume {ct_path.name}...")
    ct_hu_zyx, affine_lps = read_nifti_as_zyx(ct_path)

    with tempfile.TemporaryDirectory(prefix="custom_ct_pred_") as tmp:
        tmp_dir = Path(tmp)
        with CoreSessionContext(workspace_dir) as core:
            progress(22, "core", f"Connected to Medical Spatial Core ({core.base_url})")
            with core.connect(timeout_s=240.0) as client:
                project = ensure_project(client, f"study-{args.case_id}", f"Custom Study · {args.case_id}")
                vol_ref = dict(
                    import_volume_nifti_to_core(project, ct_path, file_name=ct_path.name, name=ct_path.name)["volume"]
                )

                progress(38, "predict", f"Running {args.backend} (task={args.task}, device={args.device})...")
                predictor = create_predictor(args.backend, endpoint_url=cfg.get("modelEndpoint") or None)
                pred_res = predictor.predict(ct_path, tmp_dir / "pred", task=args.task, device=args.device)
                progress(65, "import", f"Inference done in {pred_res.elapsed_seconds}s ({len(pred_res.masks)} structures).")

                pred_seg_ref = dict(
                    import_masks_to_core(
                        project,
                        vol_ref,
                        pred_res.masks,
                        name=f"{pred_res.model_name} ({pred_res.task})",
                    )["segmentation"]
                )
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

                progress(78, "reconstruct", "Reconstructing 3D surfaces via Core VTK `spatial.reconstruct`...")
                surfaces = reconstruct_segmentation_surfaces(project, pred_seg_ref, presets, key_prefix="pred_")

                liver_mask = np.zeros(ct_hu_zyx.shape, dtype=bool)
                tumor_mask = None
                vessel_mask = None
                couinaud_arr = np.zeros(ct_hu_zyx.shape, dtype=np.uint8)
                for m in pred_res.masks:
                    arr_zyx, _ = read_nifti_as_zyx(m.nifti_path)
                    bmask = arr_zyx > 0
                    if m.role == "liver":
                        liver_mask = bmask
                    elif m.role == "tumor":
                        tumor_mask = bmask
                    elif m.role == "vessels":
                        vessel_mask = bmask
                    elif m.role == "couinaud" and m.segment_id.startswith("pred-s"):
                        couinaud_arr[bmask] = int(m.segment_id.removeprefix("pred-s"))

                analysis = run_full_liver_analysis(
                    voxel_to_world_lps=affine_lps,
                    liver_mask_zyx=liver_mask,
                    lesions=[("AI_Tumor", tumor_mask)] if tumor_mask is not None else [],
                    predicted_tumor_zyx=tumor_mask,
                    portal_mask_zyx=vessel_mask,
                    predicted_vessels_zyx=vessel_mask,
                    couinaud_segments_zyx=couinaud_arr if couinaud_arr.any() else None,
                )

                manifest = write_review_bundle(
                    bundles_root / args.case_id,
                    case_id=args.case_id,
                    title=f"{ct_path.name} · {pred_res.model_name}",
                    shape_zyx=ct_hu_zyx.shape,
                    voxel_to_world_lps=affine_lps,
                    surfaces=surfaces,
                    analysis=analysis,
                    core_refs={
                        "workspaceId": core.workspace_id,
                        "projectId": project.project_id,
                        "volume": vol_ref,
                        "predictedSegmentation": pred_seg_ref,
                    },
                    model_info={
                        "name": pred_res.model_name,
                        "version": pred_res.model_version,
                        "task": pred_res.task,
                        "device": pred_res.device,
                        "elapsedSeconds": pred_res.elapsed_seconds,
                    },
                    ct_preview_u8_zyx=window_ct_hu_to_u8(ct_hu_zyx),
                )

    result = {
        "caseId": args.case_id,
        "projectId": f"study-{args.case_id}",
        "volumeId": vol_ref["id"],
        "viewerUrl": f"/viewer?case={args.case_id}",
        "surfaceCount": len(manifest["surfaces"]),
    }
    progress(100, "done", f"Completed custom CT prediction ({result['surfaceCount']} 3D surfaces).")
    print("__CASE_RESULT__:" + json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
