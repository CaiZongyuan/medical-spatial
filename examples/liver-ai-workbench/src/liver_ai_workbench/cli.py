"""CLI entrypoint (`liver-ai`) for end-to-end Liver Atlas demo, real AI prediction, 3D rebuild, and serving."""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import webbrowser
from pathlib import Path
from typing import Any

import numpy as np
import uvicorn
from medical_spatial import MedicalSpatialClient

from .atlas_io import load_atlas_case, read_nifti_as_zyx, write_nifti_from_zyx
from .bundle import window_ct_hu_to_u8, write_review_bundle
from .core_bridge import (
    DEFAULT_REPO_ROOT,
    ManagedCoreServer,
    SurfaceStylePreset,
    ensure_project,
    fetch_volume_as_nifti,
    import_atlas_reference_to_core,
    import_masks_to_core,
    import_volume_nifti_to_core,
    reconstruct_segmentation_surfaces,
)
from .models import create_predictor
from .server import create_app
from .spatial_analysis import run_full_liver_analysis


def _default_bundles_dir() -> Path:
    return DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-bundles"


def _default_workspace_dir() -> Path:
    return DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-workspace"


def _cmd_demo_atlas(args: argparse.Namespace) -> int:
    atlas_path = Path(args.atlas).expanduser().resolve()
    case = load_atlas_case(atlas_path, args.case)
    bundles_root = Path(args.out).expanduser().resolve()
    workspace_dir = Path(args.workspace).expanduser().resolve()

    print(
        f"[1/5] Loaded Liver Atlas '{case.case_id}' shape={case.shape_zyx} spacing={case.spacing_zyx_mm} mm "
        f"(lesions={case.lesion_count}, couinaud={case.has_couinaud_segments})"
    )

    with tempfile.TemporaryDirectory(prefix="liver_ai_demo_") as tmp:
        tmp_dir = Path(tmp)
        with ManagedCoreServer(workspace_dir) as core:
            print(f"[2/5] Connected to isolated Medical Spatial Core at {core.base_url}")
            with core.connect(timeout_s=180.0) as client:
                project = ensure_project(client, f"atlas-{case.case_id}", f"Liver Atlas {case.case_id}")

                # Import CT + Reference Anatomy
                vol_ref, ref_seg_ref, ref_presets = import_atlas_reference_to_core(
                    project,
                    case,
                    tmp_dir / "ref_masks",
                )

                # Run Predictor (atlas-replay by default, or real totalsegmentator / heuristic-smoke)
                ct_nifti_path = tmp_dir / f"{case.case_id}_ct.nii.gz"
                write_nifti_from_zyx(case.ct_hu_zyx, case.voxel_to_world_lps, ct_nifti_path, dtype=np.int16)
                predictor = create_predictor(
                    args.backend,
                    atlas_path=atlas_path,
                    atlas_case_id=case.case_id,
                    endpoint_url=args.model_endpoint,
                )
                print(f"[3/5] Running predictor backend='{args.backend}' task='{args.task}' ...")
                pred_res = predictor.predict(
                    ct_nifti_path,
                    tmp_dir / "pred_masks",
                    task=args.task,
                    device=args.device,
                )
                pred_import = import_masks_to_core(
                    project,
                    vol_ref,
                    pred_res.masks,
                    name=f"{pred_res.model_name} ({pred_res.task})",
                )
                pred_seg_ref = dict(pred_import["segmentation"])
                pred_presets = {
                    m.segment_id: SurfaceStylePreset(
                        segment_id=m.segment_id,
                        label=m.label,
                        group="couinaud" if m.role == "couinaud" else "prediction",
                        role=m.role,
                        color_rgb=m.color_rgb,
                        opacity_3d=m.default_opacity_3d,
                        visible_3d=m.default_visible_3d,
                        couinaud_index=(
                            int(m.segment_id.removeprefix("pred-s"))
                            if m.role == "couinaud" and m.segment_id.startswith("pred-s")
                            else None
                        ),
                    )
                    for m in pred_res.masks
                }

                # Batch VTK 3D Reconstruction via Core spatial.reconstruct
                print("[4/5] Reconstructing all 3D surfaces via Core VTK `spatial.reconstruct` ...")
                ref_surfaces = reconstruct_segmentation_surfaces(
                    project,
                    ref_seg_ref,
                    ref_presets,
                    key_prefix="ref_",
                )
                pred_surfaces = reconstruct_segmentation_surfaces(
                    project,
                    pred_seg_ref,
                    pred_presets,
                    key_prefix="pred_",
                )
                all_surfaces = ref_surfaces + pred_surfaces

                # Spatial Analysis (lesion audit, Lee vessel centerlines, Couinaud A/B resection)
                print("[5/5] Running lesion audit, Lee vessel centerline tracing, and Couinaud A/B plans ...")
                pred_tumor_arr = case.pred_tumor
                pred_vessels_arr = case.pred_vessels
                couinaud_arr = case.couinaud_adjusted_zyx if case.has_couinaud_segments else None
                if args.backend != "atlas-replay":
                    for m in pred_res.masks:
                        arr_zyx, _ = read_nifti_as_zyx(m.nifti_path)
                        if m.role == "tumor":
                            pred_tumor_arr = arr_zyx > 0
                        elif m.role == "vessels":
                            pred_vessels_arr = arr_zyx > 0

                analysis = run_full_liver_analysis(
                    voxel_to_world_lps=case.voxel_to_world_lps,
                    liver_mask_zyx=case.ref_liver,
                    lesions=case.individual_lesions(),
                    predicted_tumor_zyx=pred_tumor_arr,
                    portal_mask_zyx=case.ref_portal,
                    hepatic_mask_zyx=case.ref_hepatic,
                    predicted_vessels_zyx=pred_vessels_arr,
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

    lesion_audit = manifest["analysis"]["lesionAudit"]
    print("\n=== Summary ===")
    print(f"Bundle written: {bundles_root / case.case_id}")
    print(f"3D Surfaces reconstructed via Core VTK: {len(manifest['surfaces'])}")
    print(
        f"Lesion Audit: {lesion_audit['lesionCount']} labels | "
        f"Union={lesion_audit['unionReferenceVolumeMl']} mL vs Naive Sum={lesion_audit['naiveSumVolumeMl']} mL "
        f"(double-count={lesion_audit['doubleCountedOverlapMl']} mL) | "
        f"Missed by AI={lesion_audit['missedCount']} {lesion_audit['missedLesions']} | "
        f"Union Dice={lesion_audit['unionDice']}"
    )
    for plan in manifest["analysis"].get("resectionPlans", []):
        print(
            f"  {plan['planName']}: retained liver={plan['retainedLiverVolumeMl']} mL "
            f"({plan['retainedFraction'] * 100:.1f}%), retained lesion union={plan['retainedLesionUnionVolumeMl']} mL"
        )

    if args.serve:
        return _serve_bundles(bundles_root, host=args.host, port=args.port, open_case=case.case_id, open_browser=not args.no_open)
    return 0


def _cmd_predict(args: argparse.Namespace) -> int:
    bundles_root = Path(args.out).expanduser().resolve()
    case_id = args.case_id or "ct-prediction"
    workspace_dir = Path(args.workspace).expanduser().resolve()

    with tempfile.TemporaryDirectory(prefix="liver_ai_predict_") as tmp:
        tmp_dir = Path(tmp)
        core_ctx: ManagedCoreServer | None = None
        if args.core_url:
            if not args.token or not args.workspace_id:
                raise SystemExit("--token and --workspace-id are required when --core-url is set.")
            client = MedicalSpatialClient(
                args.core_url,
                token=args.token,
                workspace_id=args.workspace_id,
                project_id=args.project,
                timeout_s=180.0,
            )
            workspace_id = args.workspace_id
        else:
            core_ctx = ManagedCoreServer(workspace_dir)
            core_ctx.start()
            client = core_ctx.connect(timeout_s=180.0)
            workspace_id = core_ctx.workspace_id

        try:
            project = ensure_project(client, args.project, f"Liver Prediction · {case_id}")
            if args.volume_ref:
                ct_path, ct_hu_zyx, affine_lps = fetch_volume_as_nifti(
                    project,
                    args.volume_ref,
                    tmp_dir / "source_ct.nii.gz",
                )
                vol_ref = dict(project.artifacts.inspect(args.volume_ref)["artifactRef"])
            elif args.ct:
                ct_path = Path(args.ct).expanduser().resolve()
                ct_hu_zyx, affine_lps = read_nifti_as_zyx(ct_path)
                vol_res = import_volume_nifti_to_core(
                    project,
                    ct_path,
                    file_name=ct_path.name,
                    name=f"{case_id} CT",
                )
                vol_ref = dict(vol_res["volume"])
            else:
                raise SystemExit("Provide either --ct <path.nii.gz> or --volume-ref <vol-id>@<rev>.")

            predictor = create_predictor(
                args.backend,
                endpoint_url=args.model_endpoint,
            )
            print(f"[1/3] Running {args.backend} (task={args.task}, device={args.device}) on {ct_path.name} ...")
            pred_res = predictor.predict(ct_path, tmp_dir / "pred_masks", task=args.task, device=args.device)
            print(f"      Finished in {pred_res.elapsed_seconds}s with {len(pred_res.masks)} non-empty structures.")

            print("[2/3] Importing predicted multi-structure masks into Core (`nifti.importMask`) ...")
            imported = import_masks_to_core(
                project,
                vol_ref,
                pred_res.masks,
                name=f"{pred_res.model_name} ({pred_res.task})",
            )
            pred_seg_ref = dict(imported["segmentation"])
            presets = {
                m.segment_id: SurfaceStylePreset(
                    segment_id=m.segment_id,
                    label=m.label,
                    group="couinaud" if m.role == "couinaud" else "prediction",
                    role=m.role,
                    color_rgb=m.color_rgb,
                    opacity_3d=m.default_opacity_3d,
                    visible_3d=m.default_visible_3d,
                    couinaud_index=(
                        int(m.segment_id.removeprefix("pred-s"))
                        if m.role == "couinaud" and m.segment_id.startswith("pred-s")
                        else None
                    ),
                )
                for m in pred_res.masks
            }

            print("[3/3] Reconstructing 3D surfaces via Core VTK (`spatial.reconstruct`) ...")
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
                bundles_root / case_id,
                case_id=case_id,
                title=f"{case_id} · {pred_res.model_name}",
                shape_zyx=ct_hu_zyx.shape,
                voxel_to_world_lps=affine_lps,
                surfaces=surfaces,
                analysis=analysis,
                core_refs={
                    "workspaceId": workspace_id,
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
            print(json.dumps({"caseId": case_id, "coreRefs": manifest["coreRefs"], "surfaceCount": len(surfaces)}, indent=2))
        finally:
            client.close()
            if core_ctx is not None:
                core_ctx.stop()

    if args.serve:
        return _serve_bundles(bundles_root, host=args.host, port=args.port, open_case=case_id, open_browser=not args.no_open)
    return 0


def _serve_bundles(
    bundles_root: Path,
    *,
    host: str,
    port: int,
    open_case: str | None = None,
    open_browser: bool = False,
) -> int:
    app = create_app(bundles_dir=bundles_root)
    url = f"http://{host}:{port}/viewer" + (f"?case={open_case}" if open_case else "")
    print(f"\nLiver AI & 3D Workbench serving at: {url}")
    print(f"Embed iframe URL:                   {url}{'&' if '?' in url else '?'}embed=1")
    print(f"API health check:                   http://{host}:{port}/health\n")
    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    uvicorn.run(app, host=host, port=port, log_level="info")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="liver-ai",
        description="Medical Spatial Liver AI prediction, VTK 3D reconstruction, and spatial analysis workbench.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_demo = sub.add_parser(
        "demo-atlas",
        help="Run a Liver Atlas case through Core NIfTI import, AI prediction/replay, VTK 3D reconstruction, and spatial analysis.",
    )
    p_demo.add_argument("--atlas", required=True, help="Path to liver-atlas repo or public/data directory")
    p_demo.add_argument("--case", default="case01", help="Case ID (default: case01)")
    p_demo.add_argument(
        "--backend",
        default="atlas-replay",
        choices=["atlas-replay", "totalsegmentator", "heuristic-smoke", "http"],
        help="Prediction backend (default: atlas-replay; use totalsegmentator for live GPU inference)",
    )
    p_demo.add_argument("--task", default="liver_full", help="Model task (default: liver_full)")
    p_demo.add_argument("--device", default="auto", help="Device: auto | gpu | cpu")
    p_demo.add_argument("--model-endpoint", default=None, help="Remote HTTP model endpoint when --backend=http")
    p_demo.add_argument("--out", default=str(_default_bundles_dir()), help="Output bundles directory")
    p_demo.add_argument("--workspace", default=str(_default_workspace_dir()), help="Isolated Core workspace directory")
    p_demo.add_argument("--serve", action="store_true", help="Launch local FastAPI + WebGL2 3D viewer after generating bundle")
    p_demo.add_argument("--host", default="127.0.0.1")
    p_demo.add_argument("--port", type=int, default=43210)
    p_demo.add_argument("--no-open", action="store_true", help="Do not auto-open browser when --serve is set")

    p_pred = sub.add_parser(
        "predict",
        help="Run AI prediction on a local CT NIfTI or an existing Core volume, import masks to Core, and reconstruct 3D.",
    )
    p_pred.add_argument("--ct", default=None, help="Path to calibrated CT .nii/.nii.gz file")
    p_pred.add_argument("--volume-ref", default=None, help="Existing Core volume ref (<id>@<rev>) when --core-url is used")
    p_pred.add_argument("--core-url", default=None, help="Existing Medical Spatial Core URL (omit to auto-launch isolated Core)")
    p_pred.add_argument("--token", default=None, help="Bearer token for existing Core service")
    p_pred.add_argument("--workspace-id", default=None, help="Workspace ID for existing Core service")
    p_pred.add_argument("--project", default="liver-ai-study", help="Core project ID")
    p_pred.add_argument("--case-id", default=None, help="Output bundle case ID")
    p_pred.add_argument(
        "--backend",
        default="totalsegmentator",
        choices=["totalsegmentator", "heuristic-smoke", "http"],
    )
    p_pred.add_argument("--task", default="liver_and_lesions")
    p_pred.add_argument("--device", default="auto")
    p_pred.add_argument("--model-endpoint", default=None)
    p_pred.add_argument("--out", default=str(_default_bundles_dir()))
    p_pred.add_argument("--workspace", default=str(_default_workspace_dir()))
    p_pred.add_argument("--serve", action="store_true")
    p_pred.add_argument("--host", default="127.0.0.1")
    p_pred.add_argument("--port", type=int, default=43210)
    p_pred.add_argument("--no-open", action="store_true")

    p_serve = sub.add_parser(
        "serve",
        help="Start the decoupled FastAPI AI prediction & WebGL2 3D embed microservice.",
    )
    p_serve.add_argument("--bundles", default=str(_default_bundles_dir()), help="Directory holding generated review bundles")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=43210)
    p_serve.add_argument("--case", default=None, help="Optional default case to open")
    p_serve.add_argument("--open", dest="open_browser", action="store_true")

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "demo-atlas":
        return _cmd_demo_atlas(args)
    if args.command == "predict":
        return _cmd_predict(args)
    if args.command == "serve":
        return _serve_bundles(
            Path(args.bundles).expanduser().resolve(),
            host=args.host,
            port=args.port,
            open_case=args.case,
            open_browser=args.open_browser,
        )
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
