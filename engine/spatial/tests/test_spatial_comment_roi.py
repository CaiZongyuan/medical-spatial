"""MS-36 per-voxel polygon ROI & box ROI atomic write enforcement tests in Python Spatial Worker."""

from __future__ import annotations

import base64
import pathlib

import numpy as np
import pytest

from medical_spatial_engine.annotation import (
    AnnotationError,
    apply_stroke_operation,
    encode_optimal_xor_patch,
)
from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.seg_import import (
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)
from medical_spatial_engine.segment_ops import (
    apply_contour_operation,
    apply_patch_operation,
    compute_region_packed_sha256,
)


def _make_grid() -> dict:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "frame-ms36-py",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [20, 20, 4],
        "voxelToWorld": [
            1.0, 0.0, 0.0, 10.0,
            0.0, 1.0, 0.0, 20.0,
            0.0, 0.0, 2.0, 30.0,
            0.0, 0.0, 0.0, 1.0,
        ],
        "storageOrder": "x-fastest",
        "dtype": "uint8",
    }


def _make_segment(
    tmp_path: pathlib.Path,
    grid: dict,
    seg_id: str,
    seg_num: int,
    label: str,
    mask_zyx: np.ndarray,
) -> dict:
    manifest, payload_bytes = encode_mask_checkpoint(mask_zyx, reference_grid=grid)
    ckpt_path: str | None = None
    if not manifest["empty"]:
        p = tmp_path / f"{seg_id}.ckpt"
        p.write_bytes(payload_bytes)
        ckpt_path = str(p)
    slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask_zyx)
    obj_digest = compute_object_digest_sha256(
        regular_grid=grid,
        segment_id=seg_id,
        segment_number=seg_num,
        label=label,
        category=None,
        prop_type=None,
        slice_digests=slice_digests,
    )
    return {
        "segmentId": seg_id,
        "segmentNumber": seg_num,
        "label": label,
        "voxelCount": int(np.count_nonzero(mask_zyx)),
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_sha,
        "objectDigestSha256": obj_digest,
        "checkpointIndex": manifest,
        "checkpointPayloadPath": ckpt_path,
        "referencedFrameCount": 0,
        "zeroFilledSliceCount": 0,
        "sourceFrameCount": 0,
        "sourceSopReferences": [],
    }


def _triangle_roi_polygon() -> dict:
    # Right triangle on z=1 with vertices at voxel centers (4,4), (12,4), (4,12)
    # LPS origin is (10,20,30) with spacing (1,1,2), so z=1 -> LPS z=32.0
    # Notice voxel (11,11,1) is INSIDE bounding box [4,13,4,13,1,2] but OUTSIDE the triangle!
    return {
        "plane": "axial",
        "sliceRange": [1, 2],
        "planeOriginLPS": [14.0, 24.0, 32.0],
        "normalLPS": [0.0, 0.0, 1.0],
        "polygonLPS": [
            [14.0, 24.0, 32.0],
            [22.0, 24.0, 32.0],
            [14.0, 32.0, 32.0],
        ],
    }


def test_stroke_per_voxel_polygon_roi_allows_inside_and_rejects_single_outside_voxel(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid()
    mask = np.zeros((4, 20, 20), dtype=np.uint8)
    seg = _make_segment(tmp_path, grid, "seg-tumor", 1, "Tumor", mask)
    roi_ijk = [4, 13, 4, 13, 1, 2]
    roi_poly = _triangle_roi_polygon()

    # 1. Stroke strictly inside triangle (voxel (6, 6, 1) -> LPS (16, 26, 32)) succeeds
    out_ok = tmp_path / "out_ok"
    res = apply_stroke_operation(
        regular_grid=grid,
        target_segment=seg,
        other_segments=[],
        existing_overlap_summary=[],
        stroke={
            "commandId": "cmd-in-tri",
            "operation": "paint",
            "plane": "axial",
            "sliceIndex": 1,
            "pointsLPS": [[16.0, 26.0, 32.0]],
            "radiusMm": 0.4,
            "roiIjk": roi_ijk,
            "roiPolygon": roi_poly,
            "clientPatchSuperseded": False,
        },
        output_dir=out_ok,
        allowed_root=tmp_path,
    )
    assert res["status"] == "ok"
    assert res["addedVoxels"] == 1

    # 2. Stroke hitting 1 single voxel inside roiIjk [4,13,4,13,1,2] but OUTSIDE triangle:
    #    voxel (11, 11, 1) -> LPS (21, 31, 32)
    out_bad = tmp_path / "out_bad"
    with pytest.raises(AnnotationError) as exc_info:
        apply_stroke_operation(
            regular_grid=grid,
            target_segment=seg,
            other_segments=[],
            existing_overlap_summary=[],
            stroke={
                "commandId": "cmd-out-tri",
                "operation": "paint",
                "plane": "axial",
                "sliceIndex": 1,
                "pointsLPS": [[21.0, 31.0, 32.0]],
                "radiusMm": 0.4,
                "roiIjk": roi_ijk,
                "roiPolygon": roi_poly,
                "clientPatchSuperseded": False,
            },
            output_dir=out_bad,
            allowed_root=tmp_path,
        )
    assert exc_info.value.code == "PERMISSION_DENIED"
    assert exc_info.value.details["reason"] == "STROKE_OUT_OF_ROI"
    assert exc_info.value.details["roiConstraint"] == "polygon"
    assert exc_info.value.details["outOfRoiVoxelCount"] == 1
    assert not out_bad.exists() or list(out_bad.iterdir()) == []


def test_patch_and_contour_per_voxel_polygon_roi_reject_single_outside_voxel_atomically(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid()
    mask = np.zeros((4, 20, 20), dtype=np.uint8)
    seg = _make_segment(tmp_path, grid, "seg-tumor", 1, "Tumor", mask)
    roi_ijk = [4, 13, 4, 13, 1, 2]
    roi_poly = _triangle_roi_polygon()

    # Build a local XOR patch modifying 2 voxels inside triangle + 1 single voxel outside triangle (11,11,1)
    bbox = [4, 13, 4, 13, 1, 2]
    before_crop = mask[1:2, 4:13, 4:13]
    before_sha = compute_region_packed_sha256(before_crop)
    xor_crop = np.zeros_like(before_crop)
    xor_crop[0, 1, 1] = 1  # voxel (5,5,1) -> INSIDE triangle
    xor_crop[0, 2, 1] = 1  # voxel (5,6,1) -> INSIDE triangle
    xor_crop[0, 7, 7] = 1  # voxel (11,11,1) -> OUTSIDE triangle hypotenuse!
    enc, patch_bytes, _, _ = encode_optimal_xor_patch(xor_crop)

    out_patch_bad = tmp_path / "out_patch_bad"
    with pytest.raises(AnnotationError) as exc_info:
        apply_patch_operation(
            regular_grid=grid,
            target_segments=[seg],
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            patch_request={
                "commandId": "cmd-patch-1vox-out",
                "patches": [
                    {
                        "segmentId": "seg-tumor",
                        "bboxIjk": bbox,
                        "expectedBeforeDigestSha256": before_sha,
                        "patchEncoding": enc,
                        "payloadBase64": base64.b64encode(patch_bytes).decode("ascii"),
                    }
                ],
                "roiIjk": roi_ijk,
                "roiPolygon": roi_poly,
                "partitionMode": "allow-overlap",
                "mutexSegmentIds": [],
                "authorizedSegmentIds": ["seg-tumor"],
            },
            output_dir=out_patch_bad,
            allowed_root=tmp_path,
        )
    assert exc_info.value.code == "PERMISSION_DENIED"
    assert exc_info.value.details["reason"] == "STROKE_OUT_OF_ROI"
    assert exc_info.value.details["failedObjects"][0]["details"]["outOfRoiVoxelCount"] == 1
    assert not out_patch_bad.exists() or list(out_patch_bad.iterdir()) == []

    # Remove the 1 offending voxel -> patch now succeeds cleanly with exactly 2 added voxels!
    xor_crop[0, 7, 7] = 0
    enc_ok, patch_bytes_ok, _, _ = encode_optimal_xor_patch(xor_crop)
    out_patch_ok = tmp_path / "out_patch_ok"
    res_ok = apply_patch_operation(
        regular_grid=grid,
        target_segments=[seg],
        mutex_segments=[],
        other_segments=[],
        existing_overlap_summary=[],
        patch_request={
            "commandId": "cmd-patch-in-tri",
            "patches": [
                {
                    "segmentId": "seg-tumor",
                    "bboxIjk": bbox,
                    "expectedBeforeDigestSha256": before_sha,
                    "patchEncoding": enc_ok,
                    "payloadBase64": base64.b64encode(patch_bytes_ok).decode("ascii"),
                }
            ],
            "roiIjk": roi_ijk,
            "roiPolygon": roi_poly,
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
            "authorizedSegmentIds": ["seg-tumor"],
        },
        output_dir=out_patch_ok,
        allowed_root=tmp_path,
    )
    assert res_ok["status"] == "ok"
    assert res_ok["segmentUpdates"][0]["addedVoxels"] == 2

    # Contour that extends past triangle hypotenuse (inside roiIjk box!) is also rejected atomically
    out_contour_bad = tmp_path / "out_contour_bad"
    with pytest.raises(AnnotationError) as contour_exc:
        apply_contour_operation(
            regular_grid=grid,
            target_segment=seg,
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            contour={
                "commandId": "cmd-contour-out-tri",
                "action": "fill",
                "plane": "axial",
                "sliceIndex": 1,
                "polygonLPS": [
                    [15.0, 25.0, 32.0],
                    [21.0, 25.0, 32.0],
                    [21.0, 31.0, 32.0],
                    [15.0, 31.0, 32.0],
                ],
                "normalLPS": [0.0, 0.0, 1.0],
                "roiIjk": roi_ijk,
                "roiPolygon": roi_poly,
                "partitionMode": "allow-overlap",
                "mutexSegmentIds": [],
                "authorizedSegmentIds": ["seg-tumor"],
            },
            output_dir=out_contour_bad,
            allowed_root=tmp_path,
        )
    assert contour_exc.value.code == "PERMISSION_DENIED"
    assert contour_exc.value.details["reason"] == "STROKE_OUT_OF_ROI"
    assert not out_contour_bad.exists() or list(out_contour_bad.iterdir()) == []
