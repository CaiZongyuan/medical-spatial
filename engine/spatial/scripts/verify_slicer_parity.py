"""Independent 3D Slicer 5.12.4 Labelmap parity & XOR verification script.

Run inside 3D Slicer 5.12.4:
  Slicer.exe --no-splash --no-main-window --disable-settings \
    --python-script engine/spatial/scripts/verify_slicer_parity.py \
    --dicom-dir <RAW_TCIA_DICOM_DIR> \
    --decoded-dir <M0_DECODED_DIR> \
    --report <OUTPUT_JSON_PATH>

Loads raw DICOM CT + raw multi-frame BINARY DICOM SEG directly via 3D Slicer's
native DICOM plugins (DICOMScalarVolumePlugin + DICOMSegmentationPlugin), runs
SegmentStatisticsLogic with LabelmapSegmentStatisticsPlugin and
visibleSegmentsOnly="False", checks parent transform is None, and compares:
  - CT voxel-to-world LPS matrix & HU values (full volume + landmarks)
  - Per-segment voxel count, volume mm3 / mL (exact parity)
  - Per-segment voxel-wise XOR between Slicer binary labelmap and decoded mask (XOR == 0)
  - Pairwise overlap counts across all segment pairs (diff == 0)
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
import SegmentStatistics


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Verify decoded CT + BINARY SEG against 3D Slicer 5.12.4 Labelmap statistics and XOR."
    )
    parser.add_argument("--dicom-dir", required=True, type=pathlib.Path)
    parser.add_argument("--decoded-dir", required=True, type=pathlib.Path)
    parser.add_argument("--report", required=True, type=pathlib.Path)
    return parser.parse_args(argv)


def _ijk_to_lps_matrix(volume_node: Any) -> np.ndarray:
    ijk_to_ras = vtk.vtkMatrix4x4()
    volume_node.GetIJKToRASMatrix(ijk_to_ras)
    ras_mat = np.array(
        [[ijk_to_ras.GetElement(r, c) for c in range(4)] for r in range(4)],
        dtype=np.float64,
    )
    ras_to_lps = np.diag([-1.0, -1.0, 1.0, 1.0])
    return ras_to_lps @ ras_mat


def _run_verification(args: argparse.Namespace) -> dict[str, Any]:
    decode_report_path = args.decoded_dir / "decode-report.json"
    decode_report = json.loads(decode_report_path.read_text(encoding="utf-8"))

    ct_meta = decode_report["ct"]
    nx, ny, nz = [int(v) for v in ct_meta["grid"]["dimensionsXYZ"]]
    decoded_v2w = np.array(ct_meta["grid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))

    ct_dtype_map = {"int16": "<i2", "uint16": "<u2", "uint8": "<u1"}
    ct_dtype = ct_dtype_map[ct_meta["grid"]["dtype"]]
    decoded_ct_raw = np.frombuffer(
        (args.decoded_dir / ct_meta["relativeBinaryPath"]).read_bytes(),
        dtype=ct_dtype,
    ).reshape((nz, ny, nx))

    temp_db_dir = tempfile.mkdtemp(prefix="ms04_slicer_db_")
    try:
        slicer.mrmlScene.Clear(0)
        with DICOMUtils.TemporaryDICOMDatabase(temp_db_dir) as db:
            DICOMUtils.importDicom(str(args.dicom_dir), db)
            patient_uids = db.patients()
            if not patient_uids:
                raise RuntimeError("Slicer DICOM database imported 0 patients.")

            loaded_node_ids: list[str] = []
            for p_uid in patient_uids:
                loaded_node_ids.extend(DICOMUtils.loadPatientByUID(p_uid))

        volume_node = None
        seg_node = None
        loaded_node_classes: list[str] = []
        for node_id in loaded_node_ids:
            node = slicer.mrmlScene.GetNodeByID(node_id)
            if node is None:
                continue
            cls_name = node.GetClassName()
            loaded_node_classes.append(cls_name)
            if cls_name == "vtkMRMLScalarVolumeNode" and volume_node is None:
                volume_node = node
            elif cls_name == "vtkMRMLSegmentationNode" and seg_node is None:
                seg_node = node

        if volume_node is None:
            raise RuntimeError(f"Slicer did not load a vtkMRMLScalarVolumeNode (loaded: {loaded_node_classes}).")
        if seg_node is None:
            raise RuntimeError(f"Slicer did not load a vtkMRMLSegmentationNode (loaded: {loaded_node_classes}).")

        # Explicit parent transform checks (AC-4 / docs/research/slicer.md)
        volume_parent_transform = volume_node.GetParentTransformNode()
        seg_parent_transform = seg_node.GetParentTransformNode()
        parent_transform_clean = (volume_parent_transform is None) and (seg_parent_transform is None)

        # CT geometry & HU parity
        slicer_v2w_lps = _ijk_to_lps_matrix(volume_node)
        max_affine_diff_mm = float(np.max(np.abs(slicer_v2w_lps - decoded_v2w)))

        slicer_ct_hu = slicer.util.arrayFromVolume(volume_node)  # [z, y, x]
        if tuple(slicer_ct_hu.shape) != (nz, ny, nx):
            raise RuntimeError(
                f"Slicer CT array shape {list(slicer_ct_hu.shape)} != decoded {(nz, ny, nx)}."
            )

        # Evaluate decoded HU slice-by-slice & compare with Slicer CT volume
        max_ct_hu_diff = 0.0
        for z, sl in enumerate(ct_meta["sliceOrder"]):
            slope = float(sl["rescaleSlope"])
            intercept = float(sl["rescaleIntercept"])
            decoded_slice_hu = decoded_ct_raw[z].astype(np.float64) * slope + intercept
            diff_z = float(np.max(np.abs(decoded_slice_hu - slicer_ct_hu[z].astype(np.float64))))
            if diff_z > max_ct_hu_diff:
                max_ct_hu_diff = diff_z

        landmark_checks: list[dict[str, Any]] = []
        for sample in decode_report["huSamples"]:
            x, y, z = [int(v) for v in sample["voxelXYZ"]]
            slicer_hu = float(slicer_ct_hu[z, y, x])
            decoded_hu = float(sample["hu"])
            landmark_checks.append(
                {
                    "id": sample["id"],
                    "voxelXYZ": [x, y, z],
                    "decodedHu": decoded_hu,
                    "slicerHu": slicer_hu,
                    "huDiff": abs(decoded_hu - slicer_hu),
                }
            )

        # Ensure binary labelmap representation exists on the segmentation node
        segmentation = seg_node.GetSegmentation()
        seg_node.CreateDefaultDisplayNodes()
        display_node = seg_node.GetDisplayNode()

        # Deliberately hide 1 segment to prove visibleSegmentsOnly="False" still computes ALL segments!
        all_slicer_seg_ids = [
            segmentation.GetNthSegmentID(i) for i in range(segmentation.GetNumberOfSegments())
        ]
        hidden_test_segment_name: str | None = None
        if display_node is not None and all_slicer_seg_ids:
            last_id = all_slicer_seg_ids[-1]
            display_node.SetSegmentVisibility(last_id, False)
            hidden_test_segment_name = segmentation.GetSegment(last_id).GetName()

        # Run Slicer SegmentStatisticsLogic with LabelmapSegmentStatisticsPlugin & visibleSegmentsOnly="False"
        seg_stat_logic = SegmentStatistics.SegmentStatisticsLogic()
        params = seg_stat_logic.getParameterNode()
        params.SetParameter("Segmentation", seg_node.GetID())
        params.SetParameter("ScalarVolume", volume_node.GetID())
        params.SetParameter("visibleSegmentsOnly", "False")
        params.SetParameter("LabelmapSegmentStatisticsPlugin.enabled", "True")
        params.SetParameter("ClosedSurfaceSegmentStatisticsPlugin.enabled", "False")
        params.SetParameter("ScalarVolumeSegmentStatisticsPlugin.enabled", "False")
        seg_stat_logic.computeStatistics()
        stats = seg_stat_logic.getStatistics()

        # Map Slicer segments by exact name (and verify 1-to-1 match with decoded segments)
        if len(all_slicer_seg_ids) != len(decode_report["segments"]):
            raise RuntimeError(
                f"Slicer segment count ({len(all_slicer_seg_ids)}) does not match decoded segment count ({len(decode_report['segments'])})."
            )
        slicer_seg_by_name: dict[str, str] = {}
        for sid in all_slicer_seg_ids:
            seg_obj = segmentation.GetSegment(sid)
            slicer_seg_by_name[seg_obj.GetName()] = sid

        slicer_masks_by_num: dict[int, np.ndarray] = {}
        decoded_masks_by_num: dict[int, np.ndarray] = {}
        segment_comparisons: list[dict[str, Any]] = []
        all_xor_zero = True
        all_counts_exact = True

        for dec_seg in decode_report["segments"]:
            sn = int(dec_seg["segmentNumber"])
            label = str(dec_seg["segmentLabel"])
            if label not in slicer_seg_by_name:
                raise RuntimeError(
                    f"Decoded segment #{sn} '{label}' not found in Slicer segments {sorted(slicer_seg_by_name.keys())}."
                )
            sid = slicer_seg_by_name[label]

            slicer_stat_voxels = int(stats[sid, "LabelmapSegmentStatisticsPlugin.voxel_count"])
            slicer_stat_mm3 = float(stats[sid, "LabelmapSegmentStatisticsPlugin.volume_mm3"])
            slicer_stat_ml = float(stats[sid, "LabelmapSegmentStatisticsPlugin.volume_cm3"])

            # Extract Slicer binary labelmap aligned to the reference CT scalar volume grid
            slicer_mask = (
                slicer.util.arrayFromSegmentBinaryLabelmap(seg_node, sid, volume_node) > 0
            ).astype(np.uint8)
            if tuple(slicer_mask.shape) != (nz, ny, nx):
                raise RuntimeError(
                    f"Slicer binary labelmap shape {list(slicer_mask.shape)} != {(nz, ny, nx)} for '{label}'."
                )

            decoded_mask = (
                np.frombuffer(
                    (args.decoded_dir / dec_seg["relativeMaskPath"]).read_bytes(),
                    dtype=np.uint8,
                ).reshape((nz, ny, nx))
                > 0
            ).astype(np.uint8)

            slicer_masks_by_num[sn] = slicer_mask
            decoded_masks_by_num[sn] = decoded_mask

            slicer_arr_voxels = int(np.count_nonzero(slicer_mask))
            decoded_voxels = int(dec_seg["voxelCount"])
            decoded_mm3 = float(dec_seg["volumeMm3"])
            decoded_ml = float(dec_seg["volumeMl"])

            xor_count = int(np.count_nonzero(np.logical_xor(decoded_mask > 0, slicer_mask > 0)))
            vox_diff = decoded_voxels - slicer_stat_voxels
            arr_vox_diff = decoded_voxels - slicer_arr_voxels
            mm3_diff = abs(decoded_mm3 - slicer_stat_mm3)
            ml_diff = abs(decoded_ml - slicer_stat_ml)

            if xor_count != 0:
                all_xor_zero = False
            if vox_diff != 0 or arr_vox_diff != 0:
                all_counts_exact = False

            segment_comparisons.append(
                {
                    "segmentNumber": sn,
                    "segmentLabel": label,
                    "slicerSegmentId": sid,
                    "hiddenDuringStatsCheck": (label == hidden_test_segment_name),
                    "decodedVoxelCount": decoded_voxels,
                    "slicerLabelmapVoxelCount": slicer_stat_voxels,
                    "slicerArrayVoxelCount": slicer_arr_voxels,
                    "voxelCountDiff": vox_diff,
                    "decodedVolumeMm3": decoded_mm3,
                    "slicerVolumeMm3": round(slicer_stat_mm3, 6),
                    "volumeMm3AbsDiff": round(mm3_diff, 8),
                    "decodedVolumeMl": decoded_ml,
                    "slicerVolumeMl": round(slicer_stat_ml, 6),
                    "volumeMlAbsDiff": round(ml_diff, 8),
                    "voxelWiseXorCount": xor_count,
                }
            )

        # Pairwise overlap matrix parity (Slicer binary labelmaps vs decoded masks)
        overlap_comparisons: list[dict[str, Any]] = []
        all_overlaps_exact = True
        for ov in decode_report["overlaps"]:
            a, b = int(ov["segmentNumbers"][0]), int(ov["segmentNumbers"][1])
            slicer_ov = int(np.count_nonzero(np.logical_and(slicer_masks_by_num[a] > 0, slicer_masks_by_num[b] > 0)))
            decoded_ov = int(ov["overlapVoxelCount"])
            ov_diff = decoded_ov - slicer_ov
            if ov_diff != 0:
                all_overlaps_exact = False
            overlap_comparisons.append(
                {
                    "segmentNumbers": [a, b],
                    "segmentLabels": ov["segmentLabels"],
                    "decodedOverlapVoxels": decoded_ov,
                    "slicerOverlapVoxels": slicer_ov,
                    "overlapVoxelDiff": ov_diff,
                    "relation": ov["relation"],
                }
            )

        all_passed = bool(
            parent_transform_clean
            and max_affine_diff_mm <= 1e-4
            and max_ct_hu_diff <= 1e-3
            and all_counts_exact
            and all_xor_zero
            and all_overlaps_exact
            and len(segment_comparisons) == len(decode_report["segments"])
        )

        return {
            "schemaVersion": 1,
            "status": "pass" if all_passed else "fail",
            "slicerEnvironment": {
                "applicationVersion": str(slicer.app.applicationVersion),
                "repositoryRevision": str(slicer.app.repositoryRevision),
                "vtkVersion": str(vtk.vtkVersion.GetVTKVersion()),
                "numpyVersion": str(np.__version__),
                "loadedNodeClasses": loaded_node_classes,
            },
            "slicerStatisticsConfig": {
                "plugin": "LabelmapSegmentStatisticsPlugin",
                "visibleSegmentsOnly": str(params.GetParameter("visibleSegmentsOnly")),
                "hiddenSegmentVerified": hidden_test_segment_name,
                "volumeParentTransformNode": None if volume_parent_transform is None else str(volume_parent_transform.GetName()),
                "segmentationParentTransformNode": None if seg_parent_transform is None else str(seg_parent_transform.GetName()),
                "parentTransformVerifiedNone": parent_transform_clean,
            },
            "ctParity": {
                "dimensionsXYZ": [nx, ny, nz],
                "maxVoxelToWorldLpsDiffMm": round(max_affine_diff_mm, 9),
                "maxFullVolumeHuDiff": round(max_ct_hu_diff, 6),
                "landmarks": landmark_checks,
            },
            "summary": {
                "segmentCount": len(segment_comparisons),
                "allCountsExactMatch": all_counts_exact,
                "allVoxelWiseXorZero": all_xor_zero,
                "allOverlapsExactMatch": all_overlaps_exact,
                "maxVolumeMm3AbsDiff": max((s["volumeMm3AbsDiff"] for s in segment_comparisons), default=0.0),
            },
            "segments": segment_comparisons,
            "overlaps": overlap_comparisons,
        }
    finally:
        shutil.rmtree(temp_db_dir, ignore_errors=True)


def main() -> None:
    # Slicer passes script arguments in sys.argv[1:]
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
