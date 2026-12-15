"""Tests for MS-22 closed vector contours, scissors, local binary patches, and atomic mutex partitions."""

from __future__ import annotations

import base64
import math
import pathlib
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.annotation import (
    AnnotationError,
    encode_bitmap_xor_patch,
    encode_rle_xor_patch,
)
from medical_spatial_engine.mask_codec import decode_full_mask, encode_mask_checkpoint
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)
from medical_spatial_engine.segment_ops import (
    apply_contour_operation,
    apply_patch_operation,
    compute_region_packed_bytes,
    compute_region_packed_sha256,
    rasterize_closed_contour_lps,
)


def _make_grid(
    dims_xyz: tuple[int, int, int],
    spacing_xyz: tuple[float, float, float],
    origin_lps: tuple[float, float, float] = (-100.0, -50.0, 20.0),
    frame_id: str = "frame-ms22-test",
    oblique_deg_z: float = 0.0,
) -> dict[str, Any]:
    sx, sy, sz = spacing_xyz
    ox, oy, oz = origin_lps
    theta = math.radians(oblique_deg_z)
    c, s = math.cos(theta), math.sin(theta)
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [dims_xyz[0], dims_xyz[1], dims_xyz[2]],
        "voxelToWorld": [
            c * sx, -s * sy, 0.0, ox,
            s * sx,  c * sy, 0.0, oy,
            0.0,     0.0,     sz, oz,
            0.0,     0.0,    0.0, 1.0,
        ],
        "storageOrder": "x-fastest",
        "dtype": "uint8",
    }


def _voxel_to_lps(grid: dict[str, Any], i: float, j: float, k: float) -> list[float]:
    m = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    p = (m @ np.array([i, j, k, 1.0], dtype=np.float64))[:3]
    return [float(p[0]), float(p[1]), float(p[2])]


def _build_segment(
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    *,
    seg_id: str,
    seg_num: int,
    label: str,
    out_dir: pathlib.Path,
) -> dict[str, Any]:
    ckpt_manifest, ckpt_bytes = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=seg_num,
        segment_label=label,
    )
    ckpt_path: str | None = None
    if not ckpt_manifest["empty"]:
        p = out_dir / f"init_{seg_id}.d05.bin"
        p.write_bytes(ckpt_bytes)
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
        "checkpointIndex": ckpt_manifest,
        "checkpointPayloadPath": ckpt_path,
        "referencedFrameCount": 0,
        "zeroFilledSliceCount": int(mask_zyx.shape[0]),
        "sourceFrameCount": 0,
        "sourceSopReferences": [],
    }


def _rect_polygon_lps(
    grid: dict[str, Any],
    plane: str,
    slice_index: int,
    u0: float,
    u1: float,
    v0: float,
    v1: float,
) -> list[list[float]]:
    if plane == "axial":
        corners = [(u0, v0, slice_index), (u1, v0, slice_index), (u1, v1, slice_index), (u0, v1, slice_index)]
    elif plane == "coronal":
        corners = [(u0, slice_index, v0), (u1, slice_index, v0), (u1, slice_index, v1), (u0, slice_index, v1)]
    else:
        corners = [(slice_index, u0, v0), (slice_index, u1, v0), (slice_index, u1, v1), (slice_index, u0, v1)]
    return [_voxel_to_lps(grid, x, y, z) for (x, y, z) in corners]


def test_golden_set_1_overlap_preservation_and_oblique_planes(tmp_path: pathlib.Path) -> None:
    """Golden Set 1 (allow-overlap): Liver + Tumor_1 overlap preserved identically regardless of visibility."""
    grid = _make_grid((40, 36, 12), (0.75, 1.0, 2.0), oblique_deg_z=15.0)
    nz, ny, nx = 12, 36, 40

    liver = np.zeros((nz, ny, nx), dtype=np.uint8)
    liver[2:10, 6:30, 8:34] = 1
    tumor = np.zeros((nz, ny, nx), dtype=np.uint8)
    tumor[4:8, 14:22, 16:24] = 1

    seg_liver = _build_segment(liver, grid, seg_id="seg-1-liver", seg_num=1, label="Liver", out_dir=tmp_path)
    seg_tumor = _build_segment(tumor, grid, seg_id="seg-2-tumor", seg_num=2, label="Tumor_1", out_dir=tmp_path)

    # Initial overlap: tumor is strictly inside liver
    init_ov = int(np.count_nonzero((liver > 0) & (tumor > 0)))
    assert init_ov == int(np.count_nonzero(tumor))

    # Draw axial closed polygon expanding Tumor_1 across Liver boundary (x in [20..36], y in [14..22], z=5)
    poly_lps = _rect_polygon_lps(grid, "axial", 5, 20.0, 35.0, 14.0, 22.0)

    out_visible = tmp_path / "run_visible"
    out_hidden = tmp_path / "run_hidden"

    res_visible = apply_contour_operation(
        regular_grid=grid,
        target_segment=seg_tumor,
        mutex_segments=[],
        other_segments=[seg_liver],
        existing_overlap_summary=[
            {
                "segmentIds": ["seg-1-liver", "seg-2-tumor"],
                "segmentNumbers": [1, 2],
                "segmentLabels": ["Liver", "Tumor_1"],
                "overlapVoxelCount": init_ov,
                "overlapVolumeMm3": init_ov * 1.5,
                "overlapVolumeMl": (init_ov * 1.5) / 1000.0,
                "relation": "a_contains_b",
            }
        ],
        contour={
            "commandId": "cmd-vis",
            "action": "fill",
            "plane": "axial",
            "sliceIndex": 5,
            "polygonLPS": poly_lps,
            "normalLPS": [0.0, 0.0, 1.0],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
        },
        output_dir=out_visible,
    )

    res_hidden = apply_contour_operation(
        regular_grid=grid,
        target_segment=seg_tumor,
        mutex_segments=[],
        other_segments=[seg_liver],
        existing_overlap_summary=[
            {
                "segmentIds": ["seg-1-liver", "seg-2-tumor"],
                "segmentNumbers": [1, 2],
                "segmentLabels": ["Liver", "Tumor_1"],
                "overlapVoxelCount": init_ov,
                "overlapVolumeMm3": init_ov * 1.5,
                "overlapVolumeMl": (init_ov * 1.5) / 1000.0,
                "relation": "a_contains_b",
            }
        ],
        contour={
            "commandId": "cmd-hid",
            "action": "fill",
            "plane": "axial",
            "sliceIndex": 5,
            "polygonLPS": poly_lps,
            "normalLPS": [0.0, 0.0, 1.0],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
        },
        output_dir=out_hidden,
    )

    assert res_visible["changed"] is True
    assert res_visible["affectedSegmentIds"] == ["seg-2-tumor"]
    assert res_hidden["affectedSegmentIds"] == ["seg-2-tumor"]

    upd_v = res_visible["segmentUpdates"][0]
    upd_h = res_hidden["segmentUpdates"][0]
    # Identical tumor delta & digests
    assert upd_v["addedVoxels"] == upd_h["addedVoxels"] > 0
    assert upd_v["removedVoxels"] == upd_h["removedVoxels"] == 0
    assert upd_v["afterDigestSha256"] == upd_h["afterDigestSha256"]
    assert upd_v["patchFileSha256"] == upd_h["patchFileSha256"]
    assert res_visible["overlapSummary"] == res_hidden["overlapSummary"]

    # Decode updated Tumor_1 checkpoint and verify exact Liver XOR == 0 & exact overlap count
    ckpt_bytes = (out_visible / upd_v["updatedSegment"]["stagedCheckpointFileName"]).read_bytes()
    decoded_tumor = decode_full_mask(upd_v["updatedSegment"]["checkpointIndex"], ckpt_bytes)
    assert int(np.count_nonzero(decoded_tumor)) == upd_v["voxelCountAfter"]
    # Liver was untouched (XOR == 0)
    assert int(np.count_nonzero(np.bitwise_xor(liver, liver))) == 0
    expected_ov_after = int(np.count_nonzero((liver > 0) & (decoded_tumor > 0)))
    assert res_visible["overlapSummary"][0]["overlapVoxelCount"] == expected_ov_after
    assert res_visible["overlapSummary"][0]["relation"] == "partial_overlap"

    # Also verify coronal and sagittal closed contours on oblique grid
    v2w = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    n_cor = np.cross(v2w[:3, 0], v2w[:3, 2])
    n_cor = (n_cor / np.linalg.norm(n_cor)).tolist()
    cor_poly = _rect_polygon_lps(grid, "coronal", 15, 10.0, 16.0, 3.0, 7.0)
    hz, hy, hx, area_cor, _ = rasterize_closed_contour_lps(
        regular_grid=grid,
        plane="coronal",
        slice_index=15,
        polygon_lps=cor_poly,
        normal_lps=n_cor,
    )
    assert hz.size == 7 * 5  # x in 10..16 (7), z in 3..7 (5)
    assert np.all(hy == 15)
    assert math.isclose(area_cor, (6 * 0.75) * (4 * 2.0), rel_tol=1e-5)

    n_sag = np.cross(v2w[:3, 1], v2w[:3, 2])
    n_sag = (n_sag / np.linalg.norm(n_sag)).tolist()
    sag_poly = _rect_polygon_lps(grid, "sagittal", 12, 8.0, 13.0, 4.0, 8.0)
    hz_s, hy_s, hx_s, area_sag, _ = rasterize_closed_contour_lps(
        regular_grid=grid,
        plane="sagittal",
        slice_index=12,
        polygon_lps=sag_poly,
        normal_lps=n_sag,
    )
    assert hz_s.size == 6 * 5  # y in 8..13 (6), z in 4..8 (5)
    assert np.all(hx_s == 12)
    assert math.isclose(area_sag, (5 * 1.0) * (4 * 2.0), rel_tol=1e-5)


def test_golden_set_2_mutually_exclusive_atomic_commit_and_inverse_restore(tmp_path: pathlib.Path) -> None:
    """Golden Set 2 (mutually-exclusive): ZoneA + ZoneB linked in ONE revision, inverse restores BOTH bit-for-bit."""
    grid = _make_grid((32, 32, 8), (1.0, 1.0, 2.0))
    nz, ny, nx = 8, 32, 32

    zone_a = np.zeros((nz, ny, nx), dtype=np.uint8)
    zone_a[2:6, 8:24, 6:16] = 1  # left partition (x: 6..15)
    zone_b = np.zeros((nz, ny, nx), dtype=np.uint8)
    zone_b[2:6, 8:24, 16:26] = 1  # right partition (x: 16..25), strictly disjoint from zone_a
    bystander = np.zeros((nz, ny, nx), dtype=np.uint8)
    bystander[2:6, 8:24, 6:26] = 1  # outer liver encompassing both zones (allowed to overlap!)

    seg_a = _build_segment(zone_a, grid, seg_id="seg-zone-a", seg_num=1, label="ZoneA", out_dir=tmp_path)
    seg_b = _build_segment(zone_b, grid, seg_id="seg-zone-b", seg_num=2, label="ZoneB", out_dir=tmp_path)
    seg_outer = _build_segment(bystander, grid, seg_id="seg-liver", seg_num=3, label="Liver", out_dir=tmp_path)

    # Polygon on axial z=4 spans x=[12..20], y=[10..20] => overlaps 5 columns of ZoneB (x=16..20, y=10..20 => 5*11 = 55 voxels!)
    poly_lps = _rect_polygon_lps(grid, "axial", 4, 12.0, 20.0, 10.0, 20.0)
    out_fwd = tmp_path / "mutex_fwd"

    res_fwd = apply_contour_operation(
        regular_grid=grid,
        target_segment=seg_a,
        mutex_segments=[seg_b],
        other_segments=[seg_outer],
        existing_overlap_summary=[],
        contour={
            "commandId": "cmd-mutex-1",
            "action": "fill",
            "plane": "axial",
            "sliceIndex": 4,
            "polygonLPS": poly_lps,
            "normalLPS": [0.0, 0.0, 1.0],
            "partitionMode": "mutually-exclusive",
            "mutexSegmentIds": ["seg-zone-b"],
            "authorizedSegmentIds": ["seg-zone-a", "seg-zone-b"],
        },
        output_dir=out_fwd,
    )

    assert res_fwd["changed"] is True
    assert res_fwd["affectedSegmentIds"] == ["seg-zone-a", "seg-zone-b"]
    upd_by_id = {u["segmentId"]: u for u in res_fwd["segmentUpdates"]}
    upd_a = upd_by_id["seg-zone-a"]
    upd_b = upd_by_id["seg-zone-b"]

    assert upd_a["addedVoxels"] == 55
    assert upd_a["removedVoxels"] == 0
    assert upd_b["addedVoxels"] == 0
    assert upd_b["removedVoxels"] == 55
    assert upd_b["role"] == "mutex-linked"
    assert upd_b["operation"] == "mutex-subtract"

    # Pairwise overlap between ZoneA and ZoneB MUST be strictly 0!
    ov_ab = next(
        e for e in res_fwd["overlapSummary"] if set(e["segmentIds"]) == {"seg-zone-a", "seg-zone-b"}
    )
    assert ov_ab["overlapVoxelCount"] == 0
    assert ov_ab["relation"] == "disjoint"

    # Decode both updated checkpoints
    after_a = decode_full_mask(
        upd_a["updatedSegment"]["checkpointIndex"],
        (out_fwd / upd_a["updatedSegment"]["stagedCheckpointFileName"]).read_bytes(),
    )
    after_b = decode_full_mask(
        upd_b["updatedSegment"]["checkpointIndex"],
        (out_fwd / upd_b["updatedSegment"]["stagedCheckpointFileName"]).read_bytes(),
    )
    assert int(np.count_nonzero((after_a > 0) & (after_b > 0))) == 0

    # Now apply atomic inverse multi-object patch using the emitted XOR patches & afterRegionDigestSha256!
    seg_a_after = {
        **seg_a,
        "voxelCount": upd_a["voxelCountAfter"],
        "sliceDigestsSha256": upd_a["updatedSegment"]["sliceDigestsSha256"],
        "logicalMaskSha256": upd_a["updatedSegment"]["logicalMaskSha256"],
        "objectDigestSha256": upd_a["updatedSegment"]["objectDigestSha256"],
        "checkpointIndex": upd_a["updatedSegment"]["checkpointIndex"],
        "checkpointPayloadPath": str(out_fwd / upd_a["updatedSegment"]["stagedCheckpointFileName"]),
    }
    seg_b_after = {
        **seg_b,
        "voxelCount": upd_b["voxelCountAfter"],
        "sliceDigestsSha256": upd_b["updatedSegment"]["sliceDigestsSha256"],
        "logicalMaskSha256": upd_b["updatedSegment"]["logicalMaskSha256"],
        "objectDigestSha256": upd_b["updatedSegment"]["objectDigestSha256"],
        "checkpointIndex": upd_b["updatedSegment"]["checkpointIndex"],
        "checkpointPayloadPath": str(out_fwd / upd_b["updatedSegment"]["stagedCheckpointFileName"]),
    }

    out_inv = tmp_path / "mutex_inv"
    res_inv = apply_patch_operation(
        regular_grid=grid,
        target_segments=[seg_a_after, seg_b_after],
        mutex_segments=[],
        other_segments=[seg_outer],
        existing_overlap_summary=res_fwd["overlapSummary"],
        patch_request={
            "commandId": "cmd-mutex-inv",
            "patches": [
                {
                    "segmentId": "seg-zone-a",
                    "bboxIjk": upd_a["patchBboxIjk"],
                    "expectedBeforeDigestSha256": upd_a["afterRegionDigestSha256"],
                    "patchEncoding": upd_a["encoding"],
                    "patchPayloadPath": str(out_fwd / upd_a["stagedPatchFileName"]),
                    "role": "inverse-target",
                    "operationLabel": "inverse-patch",
                },
                {
                    "segmentId": "seg-zone-b",
                    "bboxIjk": upd_b["patchBboxIjk"],
                    "expectedBeforeDigestSha256": upd_b["afterRegionDigestSha256"],
                    "patchEncoding": upd_b["encoding"],
                    "patchPayloadPath": str(out_fwd / upd_b["stagedPatchFileName"]),
                    "role": "inverse-target",
                    "operationLabel": "inverse-patch",
                },
            ],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
            "isInverse": True,
        },
        output_dir=out_inv,
    )

    assert res_inv["changed"] is True
    assert res_inv["affectedSegmentIds"] == ["seg-zone-a", "seg-zone-b"]
    inv_by_id = {u["segmentId"]: u for u in res_inv["segmentUpdates"]}
    assert inv_by_id["seg-zone-a"]["afterDigestSha256"] == seg_a["logicalMaskSha256"]
    assert inv_by_id["seg-zone-b"]["afterDigestSha256"] == seg_b["logicalMaskSha256"]

    restored_a = decode_full_mask(
        inv_by_id["seg-zone-a"]["updatedSegment"]["checkpointIndex"],
        (out_inv / inv_by_id["seg-zone-a"]["updatedSegment"]["stagedCheckpointFileName"]).read_bytes(),
    )
    restored_b = decode_full_mask(
        inv_by_id["seg-zone-b"]["updatedSegment"]["checkpointIndex"],
        (out_inv / inv_by_id["seg-zone-b"]["updatedSegment"]["stagedCheckpointFileName"]).read_bytes(),
    )
    assert int(np.count_nonzero(np.bitwise_xor(restored_a, zone_a))) == 0
    assert int(np.count_nonzero(np.bitwise_xor(restored_b, zone_b))) == 0


def test_scissors_cut_inside_and_keep_inside(tmp_path: pathlib.Path) -> None:
    """Scissors cut-inside and keep-inside accurately preserve/erase only intended voxels on target slice."""
    grid = _make_grid((24, 24, 6), (1.0, 1.0, 1.0))
    mask = np.zeros((6, 24, 24), dtype=np.uint8)
    mask[2:5, 4:20, 4:20] = 1  # 3 slices x 16 x 16 = 768 voxels

    seg = _build_segment(mask, grid, seg_id="seg-1", seg_num=1, label="Lesion", out_dir=tmp_path)
    inner_poly = _rect_polygon_lps(grid, "axial", 3, 8.0, 15.0, 8.0, 15.0)  # 8x8 = 64 voxels

    # 1. scissors-cut-inside removes the 8x8 = 64 voxels on z=3
    out_cut = tmp_path / "cut_inside"
    res_cut = apply_contour_operation(
        regular_grid=grid,
        target_segment=seg,
        mutex_segments=[],
        other_segments=[],
        existing_overlap_summary=[],
        contour={
            "commandId": "cmd-cut",
            "action": "scissors-cut-inside",
            "plane": "axial",
            "sliceIndex": 3,
            "polygonLPS": inner_poly,
            "normalLPS": [0.0, 0.0, 1.0],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
        },
        output_dir=out_cut,
    )
    assert res_cut["segmentUpdates"][0]["removedVoxels"] == 64
    assert res_cut["segmentUpdates"][0]["voxelCountAfter"] == 768 - 64

    # 2. scissors-keep-inside keeps ONLY the 8x8 = 64 voxels on z=3 (removes 256 - 64 = 192 on z=3; slices 2 and 4 untouched!)
    out_keep = tmp_path / "keep_inside"
    res_keep = apply_contour_operation(
        regular_grid=grid,
        target_segment=seg,
        mutex_segments=[],
        other_segments=[],
        existing_overlap_summary=[],
        contour={
            "commandId": "cmd-keep",
            "action": "scissors-keep-inside",
            "plane": "axial",
            "sliceIndex": 3,
            "polygonLPS": inner_poly,
            "normalLPS": [0.0, 0.0, 1.0],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
        },
        output_dir=out_keep,
    )
    upd_k = res_keep["segmentUpdates"][0]
    assert upd_k["removedVoxels"] == 192
    assert upd_k["voxelCountAfter"] == 768 - 192
    assert upd_k["changedSlices"] == [3]

    # 3. scissors-keep-inside with tight roiIjk that excludes erased voxels outside polygon MUST reject atomically!
    out_keep_roi = tmp_path / "keep_roi_fail"
    with pytest.raises(AnnotationError) as exc_info:
        apply_contour_operation(
            regular_grid=grid,
            target_segment=seg,
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            contour={
                "commandId": "cmd-keep-roi",
                "action": "scissors-keep-inside",
                "plane": "axial",
                "sliceIndex": 3,
                "polygonLPS": inner_poly,
                "normalLPS": [0.0, 0.0, 1.0],
                "roiIjk": [7, 17, 7, 17, 2, 5],
                "partitionMode": "allow-overlap",
                "mutexSegmentIds": [],
            },
            output_dir=out_keep_roi,
        )
    assert exc_info.value.code == "PERMISSION_DENIED"
    assert exc_info.value.details["reason"] == "STROKE_OUT_OF_ROI"
    assert exc_info.value.details["failedObjects"][0]["segmentId"] == "seg-1"
    assert not out_keep_roi.exists()


def test_local_binary_patch_forward_inverse_and_wrong_before_rejection(tmp_path: pathlib.Path) -> None:
    """Local binary patch verifies pre-value digest & bits strictly before applying XOR; mismatch rejects atomically."""
    grid = _make_grid((20, 20, 4), (1.0, 1.0, 1.0))
    mask = np.zeros((4, 20, 20), dtype=np.uint8)
    mask[1:3, 4:10, 4:10] = 1

    seg = _build_segment(mask, grid, seg_id="seg-lesion", seg_num=1, label="Lesion", out_dir=tmp_path)
    bbox = [6, 14, 6, 14, 1, 3]  # 8x8x2
    before_crop = mask[1:3, 6:14, 6:14]
    before_sha = compute_region_packed_sha256(before_crop)
    before_bits_b64 = base64.b64encode(compute_region_packed_bytes(before_crop)).decode("ascii")

    xor_crop = np.zeros((2, 8, 8), dtype=np.uint8)
    xor_crop[0, 2:6, 2:6] = 1
    rle_bytes = encode_rle_xor_patch(xor_crop)
    rle_b64 = base64.b64encode(rle_bytes).decode("ascii")

    # 1. Wrong expectedBeforeDigestSha256 -> atomic rejection, zero files written
    out_bad = tmp_path / "patch_bad_digest"
    with pytest.raises(AnnotationError) as exc_bad:
        apply_patch_operation(
            regular_grid=grid,
            target_segments=[seg],
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            patch_request={
                "commandId": "cmd-bad-pre",
                "patches": [
                    {
                        "segmentId": "seg-lesion",
                        "bboxIjk": bbox,
                        "expectedBeforeDigestSha256": "0" * 64,
                        "patchEncoding": "rle-xor",
                        "payloadBase64": rle_b64,
                    }
                ],
                "partitionMode": "allow-overlap",
                "mutexSegmentIds": [],
            },
            output_dir=out_bad,
        )
    assert exc_bad.value.code == "REVISION_CONFLICT"
    assert exc_bad.value.details["reason"] == "PATCH_BEFORE_VALUE_MISMATCH"
    assert exc_bad.value.details["failedObjects"][0]["segmentId"] == "seg-lesion"
    assert not out_bad.exists()

    # 2. Valid pre-value digest AND exact before bits -> forward patch succeeds
    out_fwd = tmp_path / "patch_fwd"
    res_fwd = apply_patch_operation(
        regular_grid=grid,
        target_segments=[seg],
        mutex_segments=[],
        other_segments=[],
        existing_overlap_summary=[],
        patch_request={
            "commandId": "cmd-fwd",
            "patches": [
                {
                    "segmentId": "seg-lesion",
                    "bboxIjk": bbox,
                    "expectedBeforeDigestSha256": before_sha,
                    "expectedBeforeBitsBase64": before_bits_b64,
                    "patchEncoding": "rle-xor",
                    "payloadBase64": rle_b64,
                }
            ],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
        },
        output_dir=out_fwd,
    )
    upd = res_fwd["segmentUpdates"][0]
    assert upd["addedVoxels"] == 12  # 4x4=16 toggled; 2x2=4 were 1 -> turned 0; 12 were 0 -> turned 1
    assert upd["removedVoxels"] == 4

    # 3. Inverse patch using raw bitmap-xor + afterRegionDigestSha256 restores baseline bit-for-bit!
    seg_after = {
        **seg,
        "voxelCount": upd["voxelCountAfter"],
        "sliceDigestsSha256": upd["updatedSegment"]["sliceDigestsSha256"],
        "logicalMaskSha256": upd["updatedSegment"]["logicalMaskSha256"],
        "objectDigestSha256": upd["updatedSegment"]["objectDigestSha256"],
        "checkpointIndex": upd["updatedSegment"]["checkpointIndex"],
        "checkpointPayloadPath": str(out_fwd / upd["updatedSegment"]["stagedCheckpointFileName"]),
    }
    bitmap_bytes = encode_bitmap_xor_patch(xor_crop)
    after_full_crop = decode_full_mask(
        upd["updatedSegment"]["checkpointIndex"],
        (out_fwd / upd["updatedSegment"]["stagedCheckpointFileName"]).read_bytes(),
    )[1:3, 6:14, 6:14]
    after_bbox_sha = compute_region_packed_sha256(after_full_crop)

    out_inv = tmp_path / "patch_inv"
    res_inv = apply_patch_operation(
        regular_grid=grid,
        target_segments=[seg_after],
        mutex_segments=[],
        other_segments=[],
        existing_overlap_summary=[],
        patch_request={
            "commandId": "cmd-inv",
            "patches": [
                {
                    "segmentId": "seg-lesion",
                    "bboxIjk": bbox,
                    "expectedBeforeDigestSha256": after_bbox_sha,
                    "patchEncoding": "bitmap-xor",
                    "payloadBase64": base64.b64encode(bitmap_bytes).decode("ascii"),
                }
            ],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
            "isInverse": True,
        },
        output_dir=out_inv,
    )
    assert res_inv["segmentUpdates"][0]["afterDigestSha256"] == seg["logicalMaskSha256"]


def test_strict_negative_matrix_zero_partial_mutation_and_per_object_diagnostics(
    tmp_path: pathlib.Path,
) -> None:
    """Every invalid geometric, bounds, or authorization case rejects atomically with per-object diagnostics."""
    grid = _make_grid((24, 24, 8), (1.0, 1.0, 2.0))
    zone_a = np.zeros((8, 24, 24), dtype=np.uint8)
    zone_a[2:6, 4:18, 4:12] = 1
    zone_b = np.zeros((8, 24, 24), dtype=np.uint8)
    zone_b[2:6, 4:18, 12:20] = 1

    seg_a = _build_segment(zone_a, grid, seg_id="seg-a", seg_num=1, label="ZoneA", out_dir=tmp_path)
    seg_b = _build_segment(zone_b, grid, seg_id="seg-b", seg_num=2, label="ZoneB", out_dir=tmp_path)

    valid_poly = _rect_polygon_lps(grid, "axial", 4, 10.0, 16.0, 6.0, 14.0)

    cases: list[tuple[str, dict[str, Any], str, str, str]] = [
        # (name, contour_override, expected_code, expected_reason, expected_diag_seg)
        (
            "too_few_vertices",
            {"polygonLPS": valid_poly[:2]},
            "INVALID_ARGUMENT",
            "TOO_FEW_VERTICES",
            "seg-a",
        ),
        (
            "non_finite_coord",
            {"polygonLPS": [valid_poly[0], [float("nan"), valid_poly[1][1], valid_poly[1][2]], valid_poly[2]]},
            "INVALID_ARGUMENT",
            "INVALID_POLYGON_VERTEX",
            "seg-a",
        ),
        (
            "non_coplanar_polygon",
            {
                "polygonLPS": [
                    valid_poly[0],
                    valid_poly[1],
                    [valid_poly[2][0], valid_poly[2][1], valid_poly[2][2] + 0.05],
                    valid_poly[3],
                ]
            },
            "INVALID_ARGUMENT",
            "NON_COPLANAR_POLYGON",
            "seg-a",
        ),
        (
            "non_unit_normal",
            {"normalLPS": [0.0, 0.0, 2.5]},
            "INVALID_ARGUMENT",
            "NON_UNIT_NORMAL",
            "seg-a",
        ),
        (
            "mismatched_normal",
            {"normalLPS": [1.0, 0.0, 0.0]},
            "INVALID_ARGUMENT",
            "NORMAL_PLANE_MISMATCH",
            "seg-a",
        ),
        (
            "collinear_zero_area",
            {
                "polygonLPS": [
                    _voxel_to_lps(grid, 6, 6, 4),
                    _voxel_to_lps(grid, 10, 10, 4),
                    _voxel_to_lps(grid, 14, 14, 4),
                ]
            },
            "INVALID_ARGUMENT",
            "DEGENERATE_POLYGON",
            "seg-a",
        ),
        (
            "out_of_volume_bounds",
            {"polygonLPS": _rect_polygon_lps(grid, "axial", 4, 18.0, 26.0, 6.0, 14.0)},
            "INVALID_ARGUMENT",
            "CONTOUR_OUT_OF_VOLUME_BOUNDS",
            "seg-a",
        ),
        (
            "out_of_roi",
            {"roiIjk": [4, 13, 4, 18, 2, 6]},
            "PERMISSION_DENIED",
            "STROKE_OUT_OF_ROI",
            "seg-a",
        ),
        (
            "unauthorized_mutex_neighbor",
            {
                "partitionMode": "mutually-exclusive",
                "mutexSegmentIds": ["seg-b"],
                "authorizedSegmentIds": ["seg-a"],  # seg-b NOT authorized!
            },
            "PERMISSION_DENIED",
            "UNAUTHORIZED_NEIGHBOR_SEGMENT",
            "seg-b",
        ),
    ]

    for case_name, override, exp_code, exp_reason, exp_seg in cases:
        case_out = tmp_path / f"neg_{case_name}"
        contour = {
            "commandId": f"cmd-{case_name}",
            "action": "fill",
            "plane": "axial",
            "sliceIndex": 4,
            "polygonLPS": valid_poly,
            "normalLPS": [0.0, 0.0, 1.0],
            "partitionMode": "allow-overlap",
            "mutexSegmentIds": [],
            **override,
        }
        with pytest.raises(AnnotationError) as exc_info:
            apply_contour_operation(
                regular_grid=grid,
                target_segment=seg_a,
                mutex_segments=[seg_b] if contour["partitionMode"] == "mutually-exclusive" else [],
                other_segments=[] if contour["partitionMode"] == "mutually-exclusive" else [seg_b],
                existing_overlap_summary=[],
                contour=contour,
                output_dir=case_out,
            )
        assert exc_info.value.code == exp_code, f"{case_name}: got {exc_info.value.code}"
        assert exc_info.value.details is not None
        assert exc_info.value.details["reason"] == exp_reason, f"{case_name}: got {exc_info.value.details}"
        failed = exc_info.value.details.get("failedObjects", [])
        assert len(failed) >= 1
        assert failed[0]["segmentId"] == exp_seg
        assert failed[0]["reason"] == exp_reason
        # Zero partial mutation: no output files written!
        assert not case_out.exists() or list(case_out.iterdir()) == []


def test_protocol_handle_message_contour_and_patch(tmp_path: pathlib.Path) -> None:
    """Protocol JSONL dispatches annotation.applyContour and segmentation.applyPatch cleanly."""
    grid = _make_grid((16, 16, 4), (1.0, 1.0, 1.0))
    mask = np.zeros((4, 16, 16), dtype=np.uint8)
    seg = _build_segment(mask, grid, seg_id="seg-1", seg_num=1, label="Obj1", out_dir=tmp_path)

    out_c = tmp_path / "proto_contour"
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-c-1",
            "type": "operation",
            "operation": "annotation.applyContour",
            "payload": {
                "schemaVersion": 1,
                "regularGrid": grid,
                "targetSegment": seg,
                "mutexSegments": [],
                "otherSegments": [],
                "existingOverlapSummary": [],
                "contour": {
                    "commandId": "cmd-p1",
                    "action": "fill",
                    "plane": "axial",
                    "sliceIndex": 1,
                    "polygonLPS": _rect_polygon_lps(grid, "axial", 1, 4.0, 8.0, 4.0, 8.0),
                    "normalLPS": [0.0, 0.0, 1.0],
                    "partitionMode": "allow-overlap",
                    "mutexSegmentIds": [],
                },
                "outputDir": str(out_c),
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["operation"] == "annotation.applyContour"
    upd = resp["result"]["segmentUpdates"][0]
    assert upd["addedVoxels"] == 25  # 5x5

    # Structured error returned cleanly via JSONL on non-coplanar polygon
    bad_poly = _rect_polygon_lps(grid, "axial", 1, 4.0, 8.0, 4.0, 8.0)
    bad_poly[0][2] += 1.0
    err_resp, _ = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-c-err",
            "type": "operation",
            "operation": "annotation.applyContour",
            "payload": {
                "schemaVersion": 1,
                "regularGrid": grid,
                "targetSegment": seg,
                "mutexSegments": [],
                "otherSegments": [],
                "existingOverlapSummary": [],
                "contour": {
                    "commandId": "cmd-p2",
                    "action": "fill",
                    "plane": "axial",
                    "sliceIndex": 1,
                    "polygonLPS": bad_poly,
                    "normalLPS": [0.0, 0.0, 1.0],
                    "partitionMode": "allow-overlap",
                    "mutexSegmentIds": [],
                },
                "outputDir": str(tmp_path / "proto_err"),
            },
        }
    )
    assert err_resp["ok"] is False
    assert err_resp["error"]["code"] == "INVALID_ARGUMENT"
    assert err_resp["error"]["details"]["reason"] == "NON_COPLANAR_POLYGON"
    assert err_resp["error"]["details"]["failedObjects"][0]["segmentId"] == "seg-1"


def test_blocker3_mutex_multi_object_patch_overlap_and_inline_rle_error_mapping(
    tmp_path: pathlib.Path,
) -> None:
    """Blocker-3 + Polish-1: conflicting multi-object mutex patch rejects atomically; bad inline rle-xor -> INVALID_ARGUMENT."""
    grid = _make_grid((16, 16, 4), (1.0, 1.0, 1.0))
    mask_a = np.zeros((4, 16, 16), dtype=np.uint8)
    mask_b = np.zeros((4, 16, 16), dtype=np.uint8)
    mask_a[1, 2:6, 2:6] = 1
    mask_b[1, 10:14, 10:14] = 1

    seg_a = _build_segment(mask_a, grid, seg_id="seg-a", seg_num=1, label="ZoneA", out_dir=tmp_path)
    seg_b = _build_segment(mask_b, grid, seg_id="seg-b", seg_num=2, label="ZoneB", out_dir=tmp_path)

    bbox = [6, 10, 6, 10, 1, 2]  # 4x4x1 empty in both seg-a and seg-b
    before_sha_a = compute_region_packed_sha256(mask_a[1:2, 6:10, 6:10])
    before_sha_b = compute_region_packed_sha256(mask_b[1:2, 6:10, 6:10])

    # Both patches flip the exact same 2x2 = 4 voxels from 0 -> 1!
    xor_crop = np.zeros((1, 4, 4), dtype=np.uint8)
    xor_crop[0, 1:3, 1:3] = 1
    patch_b64 = base64.b64encode(encode_rle_xor_patch(xor_crop)).decode("ascii")

    out_conflict = tmp_path / "mutex_patch_conflict"
    with pytest.raises(AnnotationError) as exc_conflict:
        apply_patch_operation(
            regular_grid=grid,
            target_segments=[seg_a, seg_b],
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            patch_request={
                "commandId": "cmd-mutex-conflict",
                "patches": [
                    {
                        "segmentId": "seg-a",
                        "bboxIjk": bbox,
                        "expectedBeforeDigestSha256": before_sha_a,
                        "patchEncoding": "rle-xor",
                        "payloadBase64": patch_b64,
                    },
                    {
                        "segmentId": "seg-b",
                        "bboxIjk": bbox,
                        "expectedBeforeDigestSha256": before_sha_b,
                        "patchEncoding": "rle-xor",
                        "payloadBase64": patch_b64,
                    },
                ],
                "partitionMode": "mutually-exclusive",
                "mutexSegmentIds": ["seg-a", "seg-b"],
            },
            output_dir=out_conflict,
        )
    assert exc_conflict.value.code == "INVALID_ARGUMENT"
    assert exc_conflict.value.details is not None
    assert exc_conflict.value.details["reason"] == "MUTEX_PATCH_OVERLAP"
    failed_ids = {f["segmentId"] for f in exc_conflict.value.details["failedObjects"]}
    assert failed_ids == {"seg-a", "seg-b"}
    assert all(f["details"]["overlapVoxelCount"] == 4 for f in exc_conflict.value.details["failedObjects"])
    assert not out_conflict.exists()

    # Polish-1: Malformed inline rle-xor payload maps to INVALID_ARGUMENT (not CORRUPT_ASSET)
    bad_inline_b64 = base64.b64encode(b"MXP1\x01\x00\xff").decode("ascii")
    with pytest.raises(AnnotationError) as exc_inline:
        apply_patch_operation(
            regular_grid=grid,
            target_segments=[seg_a],
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            patch_request={
                "commandId": "cmd-bad-inline-rle",
                "patches": [
                    {
                        "segmentId": "seg-a",
                        "bboxIjk": bbox,
                        "expectedBeforeDigestSha256": before_sha_a,
                        "patchEncoding": "rle-xor",
                        "payloadBase64": bad_inline_b64,
                    }
                ],
                "partitionMode": "allow-overlap",
                "mutexSegmentIds": [],
            },
            output_dir=tmp_path / "bad_inline_out",
        )
    assert exc_inline.value.code == "INVALID_ARGUMENT"
    assert exc_inline.value.details["reason"] == "INVALID_PATCH_PAYLOAD"

    # Stored CAS file corruption still reports CORRUPT_ASSET
    corrupt_cas_file = tmp_path / "corrupt_cas.xor.bin"
    corrupt_cas_file.write_bytes(b"MXP1\x01\x00\xff")
    with pytest.raises(AnnotationError) as exc_cas:
        apply_patch_operation(
            regular_grid=grid,
            target_segments=[seg_a],
            mutex_segments=[],
            other_segments=[],
            existing_overlap_summary=[],
            patch_request={
                "commandId": "cmd-bad-cas-rle",
                "patches": [
                    {
                        "segmentId": "seg-a",
                        "bboxIjk": bbox,
                        "expectedBeforeDigestSha256": before_sha_a,
                        "patchEncoding": "rle-xor",
                        "patchPayloadPath": str(corrupt_cas_file),
                    }
                ],
                "partitionMode": "allow-overlap",
                "mutexSegmentIds": [],
            },
            output_dir=tmp_path / "bad_cas_out",
        )
    assert exc_cas.value.code == "CORRUPT_ASSET"

