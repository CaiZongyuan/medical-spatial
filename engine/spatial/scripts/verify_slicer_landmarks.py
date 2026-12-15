"""Cross-tool landmark & 3D surface parity verification inside 3D Slicer 5.12.4.

Run inside 3D Slicer 5.12.4:
  Slicer.exe --no-splash --no-main-window --disable-settings \
    --python-script engine/spatial/scripts/verify_slicer_landmarks.py \
    --dicom-dir <RAW_TCIA_DICOM_DIR> \
    --decoded-dir <M0_DECODED_DIR> \
    --surfaces-dir <M0_SURFACES_DIR> \
    --report <OUTPUT_JSON_PATH>

Verifies across 3D Slicer 5.12.4, decoded CRLM-CT-1005 grid, and VTK Flying Edges LPS surfaces:
  - Slicer application version, VTK version, explicit RAS<->LPS diag(-1,-1,1) transform, and zero parent transforms
  - Exact IJK -> RAS -> LPS coordinate & raw HU parity at 5 anatomical landmarks (including Tumor_1 interior,
    Liver∩Tumor_1 overlap, Tumor_1 boundary voxel, Liver parenchyma, and intrahepatic vessels)
  - VTK Flying Edges .vtp surface LPS bounding boxes & signed distances vs Slicer Closed Surface LPS bounds
"""

from __future__ import annotations

import argparse
import json
import pathlib
import shutil
import sys
import tempfile
import traceback
from typing import Any

import numpy as np
import slicer
import vtk
from DICOMLib import DICOMUtils


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Verify landmarks and VTK LPS surfaces against 3D Slicer 5.12.4."
    )
    parser.add_argument("--dicom-dir", required=True, type=pathlib.Path)
    parser.add_argument("--decoded-dir", required=True, type=pathlib.Path)
    parser.add_argument("--surfaces-dir", required=True, type=pathlib.Path)
    parser.add_argument("--report", required=True, type=pathlib.Path)
    return parser.parse_args(argv)


def _matrix4x4_to_numpy(vtk_mat: vtk.vtkMatrix4x4) -> np.ndarray:
    return np.array(
        [[vtk_mat.GetElement(r, c) for c in range(4)] for r in range(4)],
        dtype=np.float64,
    )


def _ras_bounds_to_lps(ras_bounds: tuple[float, float, float, float, float, float]) -> dict[str, list[float]]:
    r_min, r_max, a_min, a_max, s_min, s_max = [float(v) for v in ras_bounds]
    return {
        "minLPS": [round(-r_max, 6), round(-a_max, 6), round(s_min, 6)],
        "maxLPS": [round(-r_min, 6), round(-a_min, 6), round(s_max, 6)],
    }


def _read_vtp(vtp_path: pathlib.Path) -> vtk.vtkPolyData:
    reader = vtk.vtkXMLPolyDataReader()
    reader.SetFileName(str(vtp_path))
    reader.Update()
    return reader.GetOutput()


def _signed_distance(polydata: vtk.vtkPolyData, point: list[float]) -> float:
    dist_fn = vtk.vtkImplicitPolyDataDistance()
    dist_fn.SetInput(polydata)
    return float(dist_fn.EvaluateFunction(point))


def _find_tumor_boundary_voxel(tumor_mask: np.ndarray, seed_y: int, seed_z: int) -> list[int]:
    row = tumor_mask[seed_z, seed_y, :]
    xs = np.flatnonzero(row > 0)
    if xs.size == 0:
        raise RuntimeError(f"No Tumor_1 voxels found at y={seed_y}, z={seed_z}.")
    return [int(xs[-1]), int(seed_y), int(seed_z)]


def _run_verification(args: argparse.Namespace) -> dict[str, Any]:
    decode_report = json.loads((args.decoded_dir / "decode-report.json").read_text(encoding="utf-8"))
    ct_meta = decode_report["ct"]
    nx, ny, nz = [int(v) for v in ct_meta["grid"]["dimensionsXYZ"]]
    decoded_v2w = np.array(ct_meta["grid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))

    decoded_ct_raw = np.frombuffer(
        (args.decoded_dir / ct_meta["relativeBinaryPath"]).read_bytes(),
        dtype="<i2",
    ).reshape((nz, ny, nx))

    liver_mask = np.frombuffer(
        (args.decoded_dir / "masks/segment_1.u8.bin").read_bytes(),
        dtype=np.uint8,
    ).reshape((nz, ny, nx))
    tumor_mask = np.frombuffer(
        (args.decoded_dir / "masks/segment_5.u8.bin").read_bytes(),
        dtype=np.uint8,
    ).reshape((nz, ny, nx))

    # Load VTK Flying Edges surfaces produced by MS-05 surface_probe
    vtk_surfaces: dict[int, dict[str, Any]] = {}
    for sn in (1, 5):
        s_dir = args.surfaces_dir / f"segment_{sn}"
        manifest = json.loads((s_dir / "surface-manifest.json").read_text(encoding="utf-8"))
        poly = _read_vtp(s_dir / "surface.vtp")
        vtk_surfaces[sn] = {"manifest": manifest, "polydata": poly}

    # Build 5 verifiable landmarks (4+ required, covering interior, overlap, boundary, parenchyma, vessel)
    tumor_boundary_xyz = _find_tumor_boundary_voxel(tumor_mask, seed_y=167, seed_z=87)
    landmark_specs = [
        {"id": "tumor_1_interior", "voxelXYZ": [124, 167, 87], "role": "Liver∩Tumor_1 interior"},
        {"id": "tumor_1_boundary_x_max", "voxelXYZ": tumor_boundary_xyz, "role": "Liver∩Tumor_1 boundary voxel"},
        {"id": "liver_remnant_parenchyma", "voxelXYZ": [155, 218, 84], "role": "Liver interior (outside Tumor_1)"},
        {"id": "hepatic_vein_lumen", "voxelXYZ": [172, 211, 93], "role": "Liver + Hepatic vein lumen"},
        {"id": "portal_vein_intrahepatic", "voxelXYZ": [153, 217, 73], "role": "Liver + Portal vein"},
    ]

    temp_db_dir = tempfile.mkdtemp(prefix="ms05_slicer_lm_")
    try:
        slicer.mrmlScene.Clear(0)
        with DICOMUtils.TemporaryDICOMDatabase(temp_db_dir) as db:
            DICOMUtils.importDicom(str(args.dicom_dir), db)
            loaded_node_ids: list[str] = []
            for p_uid in db.patients():
                loaded_node_ids.extend(DICOMUtils.loadPatientByUID(p_uid))

        volume_node = None
        seg_node = None
        for node_id in loaded_node_ids:
            node = slicer.mrmlScene.GetNodeByID(node_id)
            if node is None:
                continue
            if node.GetClassName() == "vtkMRMLScalarVolumeNode" and volume_node is None:
                volume_node = node
            elif node.GetClassName() == "vtkMRMLSegmentationNode" and seg_node is None:
                seg_node = node

        if volume_node is None or seg_node is None:
            raise RuntimeError("Failed to load CT ScalarVolumeNode and SegmentationNode in Slicer.")

        vol_parent = volume_node.GetParentTransformNode()
        seg_parent = seg_node.GetParentTransformNode()
        parent_transform_clean = (vol_parent is None) and (seg_parent is None)

        ijk_to_ras_vtk = vtk.vtkMatrix4x4()
        volume_node.GetIJKToRASMatrix(ijk_to_ras_vtk)
        ijk_to_ras = _matrix4x4_to_numpy(ijk_to_ras_vtk)
        ras_to_lps = np.diag([-1.0, -1.0, 1.0, 1.0])
        ijk_to_lps_slicer = ras_to_lps @ ijk_to_ras

        slicer_ct_hu = slicer.util.arrayFromVolume(volume_node)

        # Configure Slicer Closed Surface conversion with zero smoothing so we compare raw surface bounds cleanly
        segmentation = seg_node.GetSegmentation()
        segmentation.SetConversionParameter("Smoothing factor", "0.0")
        seg_node.CreateClosedSurfaceRepresentation()

        slicer_seg_by_name: dict[str, str] = {}
        for i in range(segmentation.GetNumberOfSegments()):
            sid = segmentation.GetNthSegmentID(i)
            slicer_seg_by_name[segmentation.GetSegment(sid).GetName()] = sid

        slicer_labelmaps: dict[int, np.ndarray] = {}
        slicer_surfaces_ras: dict[int, vtk.vtkPolyData] = {}
        surface_comparisons: list[dict[str, Any]] = []

        for sn, seg_name in ((1, "Liver"), (5, "Tumor_1")):
            sid = slicer_seg_by_name[seg_name]
            slicer_labelmaps[sn] = (
                slicer.util.arrayFromSegmentBinaryLabelmap(seg_node, sid, volume_node) > 0
            ).astype(np.uint8)

            closed_surface = vtk.vtkPolyData()
            seg_node.GetClosedSurfaceRepresentation(sid, closed_surface)
            slicer_surfaces_ras[sn] = closed_surface

            slicer_lps_bounds = _ras_bounds_to_lps(closed_surface.GetBounds())
            vtk_lps_bounds = vtk_surfaces[sn]["manifest"]["boundsLPS"]
            min_diff = [
                abs(slicer_lps_bounds["minLPS"][k] - vtk_lps_bounds["minLPS"][k])
                for k in range(3)
            ]
            max_diff = [
                abs(slicer_lps_bounds["maxLPS"][k] - vtk_lps_bounds["maxLPS"][k])
                for k in range(3)
            ]
            max_bound_diff_mm = max(min_diff + max_diff)

            surface_comparisons.append(
                {
                    "segmentNumber": sn,
                    "segmentLabel": seg_name,
                    "vtkVertexCount": int(vtk_surfaces[sn]["manifest"]["vertexCount"]),
                    "vtkTriangleCount": int(vtk_surfaces[sn]["manifest"]["triangleCount"]),
                    "vtkDegenerateTriangleCount": int(vtk_surfaces[sn]["manifest"]["degenerateTriangleCount"]),
                    "vtkBoundsLPS": vtk_lps_bounds,
                    "slicerClosedSurfacePoints": int(closed_surface.GetNumberOfPoints()),
                    "slicerClosedSurfaceCells": int(closed_surface.GetNumberOfCells()),
                    "slicerClosedSurfaceSmoothingFactor": 0.0,
                    "slicerBoundsLPS": slicer_lps_bounds,
                    "maxBoundsDiffMm": round(max_bound_diff_mm, 6),
                    "maskVolumeMm3": float(vtk_surfaces[sn]["manifest"]["maskVolumeMm3"]),
                    "vtkSurfaceEnclosedVolumeMm3": float(vtk_surfaces[sn]["manifest"]["surfaceEnclosedVolumeMm3"]),
                }
            )

        landmark_results: list[dict[str, Any]] = []
        max_lps_diff_mm = 0.0
        max_hu_diff = 0.0
        all_membership_match = True

        for spec in landmark_specs:
            x, y, z = spec["voxelXYZ"]
            ijk_h = np.array([float(x), float(y), float(z), 1.0], dtype=np.float64)

            decoded_lps = (decoded_v2w @ ijk_h)[:3]
            slicer_ras = (ijk_to_ras @ ijk_h)[:3]
            slicer_lps = (ijk_to_lps_slicer @ ijk_h)[:3]
            lps_diff_mm = float(np.linalg.norm(decoded_lps - slicer_lps))
            max_lps_diff_mm = max(max_lps_diff_mm, lps_diff_mm)

            sl = ct_meta["sliceOrder"][z]
            raw_int16 = int(decoded_ct_raw[z, y, x])
            decoded_hu = float(raw_int16 * float(sl["rescaleSlope"]) + float(sl["rescaleIntercept"]))
            slicer_hu = float(slicer_ct_hu[z, y, x])
            hu_diff = abs(decoded_hu - slicer_hu)
            max_hu_diff = max(max_hu_diff, hu_diff)

            dec_liver = bool(liver_mask[z, y, x] > 0)
            dec_tumor = bool(tumor_mask[z, y, x] > 0)
            sl_liver = bool(slicer_labelmaps[1][z, y, x] > 0)
            sl_tumor = bool(slicer_labelmaps[5][z, y, x] > 0)
            if dec_liver != sl_liver or dec_tumor != sl_tumor:
                all_membership_match = False

            vtk_liver_dist = _signed_distance(vtk_surfaces[1]["polydata"], decoded_lps.tolist())
            vtk_tumor_dist = _signed_distance(vtk_surfaces[5]["polydata"], decoded_lps.tolist())
            slicer_tumor_dist = _signed_distance(slicer_surfaces_ras[5], slicer_ras.tolist())

            landmark_results.append(
                {
                    "id": spec["id"],
                    "role": spec["role"],
                    "voxelXYZ": [x, y, z],
                    "decodedLPS": [round(float(v), 6) for v in decoded_lps],
                    "slicerRAS": [round(float(v), 6) for v in slicer_ras],
                    "slicerLPS": [round(float(v), 6) for v in slicer_lps],
                    "lpsDiffMm": round(lps_diff_mm, 8),
                    "rawInt16": raw_int16,
                    "decodedHu": round(decoded_hu, 4),
                    "slicerHu": round(slicer_hu, 4),
                    "huDiff": round(hu_diff, 6),
                    "decodedMembership": {"liver": dec_liver, "tumor1": dec_tumor},
                    "slicerMembership": {"liver": sl_liver, "tumor1": sl_tumor},
                    "vtkLiverSignedDistanceMm": round(vtk_liver_dist, 6),
                    "vtkTumor1SignedDistanceMm": round(vtk_tumor_dist, 6),
                    "slicerTumor1SignedDistanceMm": round(slicer_tumor_dist, 6),
                    "tumor1SurfaceDistDiffMm": round(abs(vtk_tumor_dist - slicer_tumor_dist), 6),
                }
            )

        max_surface_bound_diff = max(s["maxBoundsDiffMm"] for s in surface_comparisons)
        all_passed = bool(
            parent_transform_clean
            and max_lps_diff_mm <= 1e-4
            and max_hu_diff <= 1e-3
            and all_membership_match
            and max_surface_bound_diff <= 1e-3
        )

        return {
            "schemaVersion": 1,
            "status": "pass" if all_passed else "fail",
            "slicerEnvironment": {
                "applicationVersion": str(slicer.app.applicationVersion),
                "repositoryRevision": str(slicer.app.repositoryRevision),
                "vtkVersion": str(vtk.vtkVersion.GetVTKVersion()),
                "numpyVersion": str(np.__version__),
            },
            "transformAudit": {
                "rasToLpsMatrix": ras_to_lps.tolist(),
                "slicerIjkToRasMatrix": np.round(ijk_to_ras, 8).tolist(),
                "slicerIjkToLpsMatrix": np.round(ijk_to_lps_slicer, 8).tolist(),
                "decodedVoxelToWorldLpsMatrix": np.round(decoded_v2w, 8).tolist(),
                "maxMatrixDiffMm": round(float(np.max(np.abs(ijk_to_lps_slicer - decoded_v2w))), 9),
                "volumeParentTransformNode": None if vol_parent is None else str(vol_parent.GetName()),
                "segmentationParentTransformNode": None if seg_parent is None else str(seg_parent.GetName()),
                "parentTransformVerifiedNone": parent_transform_clean,
            },
            "summary": {
                "landmarkCount": len(landmark_results),
                "maxLandmarkLpsDiffMm": round(max_lps_diff_mm, 8),
                "maxLandmarkHuDiff": round(max_hu_diff, 6),
                "allMembershipExactMatch": all_membership_match,
                "maxSurfaceBoundsDiffMm": round(max_surface_bound_diff, 6),
            },
            "surfaces": surface_comparisons,
            "landmarks": landmark_results,
        }
    finally:
        shutil.rmtree(temp_db_dir, ignore_errors=True)


def main() -> None:
    try:
        args = _parse_args(sys.argv[1:])
        report = _run_verification(args)
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        exit_code = 0 if report.get("status") == "pass" else 1
    except Exception as exc:
        err_report = {
            "schemaVersion": 1,
            "status": "error",
            "errorType": type(exc).__name__,
            "message": str(exc),
        }
        try:
            args = _parse_args(sys.argv[1:])
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(json.dumps(err_report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        except Exception:
            pass
        sys.stderr.write(traceback.format_exc() + "\n")
        exit_code = 1

    slicer.util.exit(exit_code)


if __name__ == "__main__":
    main()
