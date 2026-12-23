"""Runnable uv case script: Fetch Liver Atlas case -> Core import -> AI prediction -> VTK 3D -> Spatial Analysis.

Can be executed directly from the terminal OR triggered with one click from the Workbench UI:
    uv run --directory examples/liver-ai-workbench python cases/scripts/run_liver_atlas_case.py --case case01
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

import numpy as np

from liver_ai_workbench.atlas_io import load_atlas_case, read_nifti_as_zyx, write_nifti_from_zyx
from liver_ai_workbench.bundle import write_review_bundle
from liver_ai_workbench.catalog import _ensure_liver_atlas_files, load_workbench_config
from liver_ai_workbench.core_bridge import (
    CoreSessionContext,
    DEFAULT_REPO_ROOT,
    SurfaceStylePreset,
    ensure_project,
    import_atlas_reference_to_core,
    import_masks_to_core,
    reconstruct_segmentation_surfaces,
)
from liver_ai_workbench.models import create_predictor
from liver_ai_workbench.spatial_analysis import run_full_liver_analysis


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", default="case01", choices=["case01", "case02", "case03"])
    parser.add_argument(
        "--backend",
        default="atlas-replay",
        choices=["atlas-replay", "totalsegmentator", "heuristic-smoke", "http"],
    )
    parser.add_argument("--task", default="liver_full")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--bundles-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-bundles"))
    parser.add_argument("--workspace-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-workspace"))
    args = parser.parse_args()

    bundles_root = Path(args.bundles_dir).expanduser().resolve()
    workspace_dir = Path(args.workspace_dir).expanduser().resolve()
    cfg = load_workbench_config(bundles_root)

    def progress(pct: int, phase: str, msg: str) -> None:
        print(f"[{pct:3d}%] ({phase}) {msg}", flush=True)

    progress(5, "fetch", f"Resolving Liver Atlas case '{args.case}' (cache or public GitHub release)...")
    atlas_dir = _ensure_liver_atlas_files(args.case, bundles_root, progress)
    case = load_atlas_case(atlas_dir, args.case)
    progress(
        18,
        "loaded",
        f"Loaded {case.case_id}: shape={case.shape_zyx}, spacing={case.spacing_zyx_mm} mm, lesions={case.lesion_count}",
    )

    with tempfile.TemporaryDirectory(prefix=f"case_script_{case.case_id}_") as tmp:
        tmp_dir = Path(tmp)
        with CoreSessionContext(workspace_dir) as core:
            progress(28, "core", f"Connected to Medical Spatial Core ({core.base_url})")
            with core.connect(timeout_s=240.0) as client:
                project = ensure_project(client, f"atlas-{case.case_id}", f"Liver Atlas {case.case_id}")
                vol_ref, ref_seg_ref, ref_presets = import_atlas_reference_to_core(project, case, tmp_dir / "ref")
                progress(42, "predict", f"Running predictor backend='{args.backend}' task='{args.task}' device='{args.device}'...")

                ct_nifti = write_nifti_from_zyx(case.ct_hu_zyx, case.voxel_to_world_lps, tmp_dir / "ct.nii.gz", dtype=np.int16)
                predictor = create_predictor(
                    args.backend,
                    atlas_path=atlas_dir,
                    atlas_case_id=case.case_id,
                    endpoint_url=cfg.get("modelEndpoint") or None,
                )
                pred_res = predictor.predict(ct_nifti, tmp_dir / "pred", task=args.task, device=args.device)
                progress(58, "import-pred", f"Predictor finished in {pred_res.elapsed_seconds}s ({len(pred_res.masks)} structures). Importing to Core...")

                pred_seg_ref = dict(
                    import_masks_to_core(
                        project,
                        vol_ref,
                        pred_res.masks,
                        name=f"{pred_res.model_name} ({pred_res.task})",
                    )["segmentation"]
                )
                pred_presets = {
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

                progress(70, "reconstruct", "Batch reconstructing 3D MSBG surfaces via Core VTK `spatial.reconstruct`...")
                ref_surfaces = reconstruct_segmentation_surfaces(project, ref_seg_ref, ref_presets, key_prefix="ref_")
                pred_surfaces = reconstruct_segmentation_surfaces(project, pred_seg_ref, pred_presets, key_prefix="pred_")
                all_surfaces = ref_surfaces + pred_surfaces

                progress(88, "analyze", "Computing lesion audit, Lee vessel centerlines & Couinaud resection A/B plans...")
                pred_tumor = case.pred_tumor
                pred_vessels = case.pred_vessels
                couinaud_arr = case.couinaud_adjusted_zyx if case.has_couinaud_segments else None
                if args.backend != "atlas-replay":
                    for m in pred_res.masks:
                        arr_zyx, _ = read_nifti_as_zyx(m.nifti_path)
                        if m.role == "tumor":
                            pred_tumor = arr_zyx > 0
                        elif m.role == "vessels":
                            pred_vessels = arr_zyx > 0

                analysis = run_full_liver_analysis(
                    voxel_to_world_lps=case.voxel_to_world_lps,
                    liver_mask_zyx=case.ref_liver,
                    lesions=case.individual_lesions(),
                    predicted_tumor_zyx=pred_tumor,
                    portal_mask_zyx=case.ref_portal,
                    hepatic_mask_zyx=case.ref_hepatic,
                    predicted_vessels_zyx=pred_vessels,
                    couinaud_segments_zyx=couinaud_arr,
                )

                manifest = write_review_bundle(
                    bundles_root / case.case_id,
                    case_id=case.case_id,
                    title=f"Liver Atlas · {case.case_id.upper()}",
                    shape_zyx=case.shape_zyx,
                    voxel_to_world_lps=case.voxel_to_world_lps,
                    surfaces=all_surfaces,
                    analysis=analysis,
                    core_refs={
                        "workspaceId": core.workspace_id,
                        "projectId": project.project_id,
                        "volume": vol_ref,
                        "referenceSegmentation": ref_seg_ref,
                        "predictedSegmentation": pred_seg_ref,
                    },
                    model_info={
                        "name": pred_res.model_name,
                        "version": pred_res.model_version,
                        "task": pred_res.task,
                        "device": pred_res.device,
                        "elapsedSeconds": pred_res.elapsed_seconds,
                    },
                    ct_preview_u8_zyx=case.ct_u8_zyx,
                )

    audit = manifest["analysis"]["lesionAudit"]
    progress(
        100,
        "done",
        f"Completed {case.case_id}: {len(manifest['surfaces'])} 3D surfaces, "
        f"union={audit['unionReferenceVolumeMl']} mL, missed={audit['missedLesions']}",
    )
    print(
        "__CASE_RESULT__:"
        + json.dumps(
            {
                "caseId": case.case_id,
                "projectId": f"atlas-{case.case_id}",
                "volumeId": vol_ref["id"],
                "viewerUrl": f"/viewer?case={case.case_id}",
                "surfaceCount": len(manifest["surfaces"]),
            }
        ),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
