"""Comprehensive unit tests for spatial.splitByPlane (MS-51 / SP-02.d)."""

from __future__ import annotations

import json
import math
import pathlib
import sys
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.dicom_decode import contains_local_filesystem_path
from medical_spatial_engine.mask_codec import MaskCheckpointReader, encode_mask_checkpoint
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.spatial_split import (
    DEFAULT_PLANE_TOLERANCE_MM,
    SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
    SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
    SPLIT_CLINICAL_DISCLAIMER,
    SPLIT_GEOMETRIC_RATIO_SCOPE,
    SpatialSplitError,
    run_spatial_split_by_plane_operation,
)


def _make_grid(
    dims: tuple[int, int, int] = (14, 12, 10),
    spacing: tuple[float, float, float] = (0.8, 0.8, 1.5),
    origin: tuple[float, float, float] = (-10.0, -20.0, 5.0),
    frame_id: str = "frame-split-test-001",
    rotation_z_deg: float = 0.0,
) -> dict[str, Any]:
    rad = math.radians(rotation_z_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    sx, sy, sz = spacing
    ox, oy, oz = origin
    mat = [
        c * sx, -s * sy, 0.0, ox,
        s * sx,  c * sy, 0.0, oy,
        0.0,     0.0,    sz,  oz,
        0.0,     0.0,    0.0, 1.0,
    ]
    return {
        "schemaVersion": 1,
        "spatial": {
            "schemaVersion": 1,
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": list(dims),
        "voxelToWorld": mat,
        "storageOrder": "x-fastest",
        "dtype": "uint8",
    }


def _stage_segment(
    tmp_path: pathlib.Path,
    grid: dict[str, Any],
    mask_zyx: np.ndarray,
    *,
    segment_id: str,
    segment_number: int,
    label: str,
) -> dict[str, Any]:
    manifest, payload_bytes = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=label,
    )
    ckpt_path: str | None = None
    if not manifest["empty"]:
        file_path = tmp_path / f"{segment_id}.ckpt.bin"
        file_path.write_bytes(payload_bytes)
        ckpt_path = str(file_path)
    return {
        "segmentId": segment_id,
        "segmentNumber": segment_number,
        "label": label,
        "segmentationType": "BINARY",
        "checkpointAssetId": f"asset-{segment_id}" if ckpt_path else None,
        "checkpointPayloadPath": ckpt_path,
        "checkpointManifest": manifest,
        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
    }


def _decode_staged_result_mask(
    output_dir: pathlib.Path,
    staged_seg: dict[str, Any],
    dims: tuple[int, int, int],
) -> np.ndarray:
    nx, ny, nz = dims
    manifest = staged_seg["checkpointManifest"]
    if manifest["empty"]:
        return np.zeros((nz, ny, nx), dtype=np.uint8)
    fname = staged_seg["stagedCheckpointFileName"]
    assert fname is not None
    raw_bytes = (output_dir / fname).read_bytes()
    reader = MaskCheckpointReader(manifest, raw_bytes)
    return reader.decode_full_mask()


def _brute_force_split(
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    origin_lps: tuple[float, float, float],
    normal_lps: tuple[float, float, float],
    *,
    tol: float = DEFAULT_PLANE_TOLERANCE_MM,
    on_plane_side: str = "positive",
) -> tuple[np.ndarray, np.ndarray, int]:
    """Independent voxel-by-voxel loop reference implementation using M @ [i,j,k,1]."""
    nx, ny, nz = [int(v) for v in grid["dimensionsXYZ"]]
    mat = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    o = np.array(origin_lps, dtype=np.float64)
    n = np.array(normal_lps, dtype=np.float64)
    n = n / float(np.linalg.norm(n))

    pos = np.zeros((nz, ny, nx), dtype=np.uint8)
    neg = np.zeros((nz, ny, nx), dtype=np.uint8)
    on_plane = 0

    for k in range(nz):
        for j in range(ny):
            for i in range(nx):
                if mask_zyx[k, j, i] == 0:
                    continue
                p = (mat @ np.array([float(i), float(j), float(k), 1.0], dtype=np.float64))[:3]
                d = float(np.dot(p - o, n))
                if abs(d) <= tol:
                    on_plane += 1
                is_pos = (d >= -tol) if on_plane_side == "positive" else (d > tol)
                if is_pos:
                    pos[k, j, i] = 1
                else:
                    neg[k, j, i] = 1

    return pos, neg, on_plane


def _has_leaked_path(obj: Any) -> bool:
    if isinstance(obj, str):
        return contains_local_filesystem_path(obj)
    if isinstance(obj, list):
        return any(_has_leaked_path(v) for v in obj)
    if isinstance(obj, dict):
        return any(_has_leaked_path(v) for v in obj.values())
    return False


def _make_base_payload(
    tmp_path: pathlib.Path,
    grid: dict[str, Any],
    src_seg: dict[str, Any],
    *,
    origin_lps: list[float],
    normal_lps: list[float],
    out_subdir: str = "out",
    frame_id: str | None = None,
    tol: float = DEFAULT_PLANE_TOLERANCE_MM,
    on_plane_side: str = "positive",
    limits: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], pathlib.Path]:
    out_dir = tmp_path / out_subdir
    payload: dict[str, Any] = {
        "schemaVersion": 1,
        "sourceSegmentation": {"id": "seg-src", "revision": 1},
        "grid": grid,
        "sourceSegment": src_seg,
        "planeOriginLPS": origin_lps,
        "planeNormalLPS": normal_lps,
        "planeCoordinateSystem": "LPS",
        "planeUnit": "mm",
        "planeToleranceMm": tol,
        "onPlaneSide": on_plane_side,
        "positiveSegmentId": "seg-1-pos",
        "positiveSegmentNumber": 1,
        "positiveSegmentLabel": "Object (+)",
        "negativeSegmentId": "seg-2-neg",
        "negativeSegmentNumber": 2,
        "negativeSegmentLabel": "Object (-)",
        "outputDir": str(out_dir),
        "allowedInputRoot": str(tmp_path),
        "allowedOutputRoot": str(tmp_path),
    }
    if frame_id is not None:
        payload["frameId"] = frame_id
    if limits is not None:
        payload["limits"] = limits
    return payload, out_dir


def test_split_through_center_matches_brute_force_and_conserves(tmp_path: pathlib.Path) -> None:
    dims = (14, 12, 10)
    grid = _make_grid(dims=dims, spacing=(0.8, 0.8, 1.5), origin=(-10.0, -20.0, 5.0))
    mask = np.zeros((10, 12, 14), dtype=np.uint8)
    mask[2:8, 2:10, 3:11] = 1  # 6 * 8 * 8 = 384 voxels

    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-box", segment_number=1, label="Box"
    )
    # Plane between x=6 (LPS -5.2) and x=7 (LPS -4.4) -> x = -4.8 (no on-plane voxels)
    origin_lps = [-4.8, -16.0, 11.0]
    normal_lps = [1.0, 0.0, 0.0]

    payload, out_dir = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=origin_lps, normal_lps=normal_lps, frame_id=grid["spatial"]["frameId"]
    )
    res = run_spatial_split_by_plane_operation(payload)

    assert res["status"] == "ok"
    assert res["algorithmId"] == SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID
    assert res["algorithmVersion"] == SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION
    assert res["semantics"]["displayClipPlaneUsed"] is False
    assert res["semantics"]["coordinateBasis"] == "voxel-center-lps-mm"
    assert not _has_leaked_path(res)

    pos_mask = _decode_staged_result_mask(out_dir, res["positiveSegment"], dims)
    neg_mask = _decode_staged_result_mask(out_dir, res["negativeSegment"], dims)
    ref_pos, ref_neg, ref_on_plane = _brute_force_split(
        mask, grid, tuple(origin_lps), tuple(normal_lps)
    )

    assert np.array_equal(pos_mask, ref_pos)
    assert np.array_equal(neg_mask, ref_neg)
    assert int(np.count_nonzero(pos_mask & neg_mask)) == 0
    assert np.array_equal(pos_mask | neg_mask, mask)

    cons = res["conservation"]
    assert cons["sourceVoxelCount"] == 384
    assert cons["positiveVoxelCount"] == 192
    assert cons["negativeVoxelCount"] == 192
    assert cons["onPlaneVoxelCount"] == ref_on_plane == 0
    assert cons["intersectionVoxelCount"] == 0
    assert cons["voxelSumEqualsSource"] is True
    assert cons["unionEqualsSource"] is True
    assert cons["unionLogicalMaskSha256"] == src_seg["sourceLogicalMaskSha256"]
    assert cons["positiveGeometricRatio"] == pytest.approx(0.5)
    assert cons["negativeGeometricRatio"] == pytest.approx(0.5)
    assert cons["geometricRatioScope"] == SPLIT_GEOMETRIC_RATIO_SCOPE
    assert cons["clinicalDisclaimer"] == SPLIT_CLINICAL_DISCLAIMER
    assert cons["volumeSumDeltaMm3"] <= 1e-9

    # Report JSON staged & verified
    report_path = out_dir / res["stagedReportFileName"]
    assert report_path.is_file()
    report_data = json.loads(report_path.read_text("utf-8"))
    assert report_data["conservation"]["unionEqualsSource"] is True
    assert not _has_leaked_path(report_data)


def test_split_tangent_on_plane_ownership_and_tolerance(tmp_path: pathlib.Path) -> None:
    dims = (10, 10, 10)
    grid = _make_grid(dims=dims, spacing=(1.0, 1.0, 1.0), origin=(0.0, 0.0, 0.0))
    mask = np.zeros((10, 10, 10), dtype=np.uint8)
    mask[2:6, 2:6, 2:6] = 1  # 4x4x4 = 64 voxels; x in {2,3,4,5}

    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-cube", segment_number=1, label="Cube"
    )
    # Tangent plane at x = 2.0 (passes exactly through the x=2 face = 16 voxels)
    # With normal [-1, 0, 0]: x=2 has d=0, x=3..5 have d=-1,-2,-3
    origin_lps = [2.0, 3.0, 3.0]
    normal_lps = [-1.0, 0.0, 0.0]

    # onPlaneSide="positive": the 16 grazing voxels go to positive, 48 interior voxels go to negative
    p_pos, out_pos = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=origin_lps, normal_lps=normal_lps,
        out_subdir="tangent-pos", on_plane_side="positive",
    )
    r_pos = run_spatial_split_by_plane_operation(p_pos)
    assert r_pos["conservation"]["onPlaneVoxelCount"] == 16
    assert r_pos["conservation"]["positiveVoxelCount"] == 16
    assert r_pos["conservation"]["negativeVoxelCount"] == 48
    assert r_pos["conservation"]["unionEqualsSource"] is True

    # onPlaneSide="negative": the 16 grazing voxels go to negative -> positive becomes empty!
    p_neg, out_neg = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=origin_lps, normal_lps=normal_lps,
        out_subdir="tangent-neg", on_plane_side="negative",
    )
    r_neg = run_spatial_split_by_plane_operation(p_neg)
    assert r_neg["conservation"]["onPlaneVoxelCount"] == 16
    assert r_neg["conservation"]["positiveVoxelCount"] == 0
    assert r_neg["conservation"]["negativeVoxelCount"] == 64
    assert r_neg["positiveSegment"]["checkpointManifest"]["empty"] is True
    assert r_neg["negativeSegment"]["logicalMaskSha256"] == src_seg["sourceLogicalMaskSha256"]

    # Explicit tolerance test: plane shifted by +0.5 * tol (still within tol of x=2 face)
    tol = 1e-4
    p_within, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[2.0 + 0.5 * tol, 3.0, 3.0], normal_lps=[-1.0, 0.0, 0.0],
        out_subdir="tol-within", tol=tol, on_plane_side="positive",
    )
    r_within = run_spatial_split_by_plane_operation(p_within)
    assert r_within["conservation"]["onPlaneVoxelCount"] == 16
    assert r_within["conservation"]["positiveVoxelCount"] == 16

    # Shifted by -2 * tol: x=2 has d = (2 - (2 - 2*tol))*(-1) = -2*tol < -tol -> strictly negative!
    p_outside_tol, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[2.0 - 2.0 * tol, 3.0, 3.0], normal_lps=[-1.0, 0.0, 0.0],
        out_subdir="tol-outside", tol=tol, on_plane_side="positive",
    )
    r_outside_tol = run_spatial_split_by_plane_operation(p_outside_tol)
    assert r_outside_tol["conservation"]["onPlaneVoxelCount"] == 0
    assert r_outside_tol["conservation"]["positiveVoxelCount"] == 0
    assert r_outside_tol["conservation"]["negativeVoxelCount"] == 64


def test_normal_reversal_semantics_off_plane_and_on_plane(tmp_path: pathlib.Path) -> None:
    dims = (10, 10, 10)
    grid = _make_grid(dims=dims, spacing=(1.0, 1.0, 1.0), origin=(0.0, 0.0, 0.0))
    mask = np.zeros((10, 10, 10), dtype=np.uint8)
    mask[2:7, 2:7, 2:7] = 1  # 5x5x5 = 125 voxels (x in {2,3,4,5,6})
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-cube", segment_number=1, label="Cube"
    )

    # Case A: No on-plane voxels (x = 3.5 -> x={4,5,6} (75) vs x={2,3} (50))
    p_fwd, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[3.5, 4.0, 4.0], normal_lps=[1.0, 0.0, 0.0], out_subdir="rev-a-fwd"
    )
    p_rev, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[3.5, 4.0, 4.0], normal_lps=[-1.0, 0.0, 0.0], out_subdir="rev-a-rev"
    )
    r_fwd = run_spatial_split_by_plane_operation(p_fwd)
    r_rev = run_spatial_split_by_plane_operation(p_rev)

    assert r_fwd["conservation"]["onPlaneVoxelCount"] == 0
    assert r_rev["conservation"]["onPlaneVoxelCount"] == 0
    assert r_rev["positiveSegment"]["logicalMaskSha256"] == r_fwd["negativeSegment"]["logicalMaskSha256"]
    assert r_rev["negativeSegment"]["logicalMaskSha256"] == r_fwd["positiveSegment"]["logicalMaskSha256"]

    # Case B: Exact on-plane voxels (x = 4.0 -> 25 on-plane voxels, 50 at x={5,6}, 50 at x={2,3})
    p_b_fwd, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[4.0, 4.0, 4.0], normal_lps=[1.0, 0.0, 0.0],
        out_subdir="rev-b-fwd", on_plane_side="positive",
    )
    p_b_rev_same_rule, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[4.0, 4.0, 4.0], normal_lps=[-1.0, 0.0, 0.0],
        out_subdir="rev-b-same", on_plane_side="positive",
    )
    p_b_rev_flip_rule, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[4.0, 4.0, 4.0], normal_lps=[-1.0, 0.0, 0.0],
        out_subdir="rev-b-flip", on_plane_side="negative",
    )
    r_b_fwd = run_spatial_split_by_plane_operation(p_b_fwd)
    r_b_same = run_spatial_split_by_plane_operation(p_b_rev_same_rule)
    r_b_flip = run_spatial_split_by_plane_operation(p_b_rev_flip_rule)

    assert r_b_fwd["conservation"]["onPlaneVoxelCount"] == 25
    assert r_b_fwd["conservation"]["positiveVoxelCount"] == 75
    assert r_b_fwd["conservation"]["negativeVoxelCount"] == 50

    # Same onPlaneSide="positive" keeps on-plane 25 voxels on positive under -n:
    assert r_b_same["conservation"]["positiveVoxelCount"] == 50 + 25
    assert r_b_same["conservation"]["negativeVoxelCount"] == 50
    assert r_b_same["conservation"]["unionEqualsSource"] is True

    # Negating normal AND flipping onPlaneSide swaps bit-for-bit identically!
    assert r_b_flip["positiveSegment"]["logicalMaskSha256"] == r_b_fwd["negativeSegment"]["logicalMaskSha256"]
    assert r_b_flip["negativeSegment"]["logicalMaskSha256"] == r_b_fwd["positiveSegment"]["logicalMaskSha256"]


def test_split_completely_outside_object_both_sides(tmp_path: pathlib.Path) -> None:
    dims = (10, 10, 10)
    grid = _make_grid(dims=dims, spacing=(1.0, 1.0, 1.0), origin=(0.0, 0.0, 0.0))
    mask = np.zeros((10, 10, 10), dtype=np.uint8)
    mask[3:6, 3:6, 3:6] = 1  # 27 voxels in [3,5]^3
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-small", segment_number=1, label="Small"
    )

    # All positive (plane at x = -100, normal = +X)
    p1, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[-100.0, 0.0, 0.0], normal_lps=[1.0, 0.0, 0.0], out_subdir="out-pos"
    )
    r1 = run_spatial_split_by_plane_operation(p1)
    assert r1["conservation"]["positiveVoxelCount"] == 27
    assert r1["conservation"]["negativeVoxelCount"] == 0
    assert r1["conservation"]["positiveGeometricRatio"] == 1.0
    assert r1["conservation"]["negativeGeometricRatio"] == 0.0
    assert r1["positiveSegment"]["logicalMaskSha256"] == src_seg["sourceLogicalMaskSha256"]
    assert r1["negativeSegment"]["checkpointManifest"]["empty"] is True
    assert r1["negativeSegment"]["stagedCheckpointFileName"] is None

    # All negative (plane at x = +100, normal = +X)
    p2, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[100.0, 0.0, 0.0], normal_lps=[1.0, 0.0, 0.0], out_subdir="out-neg"
    )
    r2 = run_spatial_split_by_plane_operation(p2)
    assert r2["conservation"]["positiveVoxelCount"] == 0
    assert r2["conservation"]["negativeVoxelCount"] == 27
    assert r2["conservation"]["positiveGeometricRatio"] == 0.0
    assert r2["conservation"]["negativeGeometricRatio"] == 1.0
    assert r2["positiveSegment"]["checkpointManifest"]["empty"] is True
    assert r2["negativeSegment"]["logicalMaskSha256"] == src_seg["sourceLogicalMaskSha256"]


def test_split_anisotropic_oblique_grid_matches_brute_force(tmp_path: pathlib.Path) -> None:
    dims = (12, 10, 8)
    # Non-isotropic spacing 0.5 x 0.75 x 2.0 mm AND 30-degree oblique rotation
    grid = _make_grid(
        dims=dims,
        spacing=(0.5, 0.75, 2.0),
        origin=(-12.5, 8.25, -4.0),
        rotation_z_deg=30.0,
    )
    mask = np.zeros((8, 10, 12), dtype=np.uint8)
    mask[1:7, 1:9, 2:10] = 1  # 6 * 8 * 8 = 384 voxels, voxel vol = 0.75 mm^3 -> 288 mm^3
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-oblique", segment_number=1, label="Oblique"
    )

    # Oblique unit normal [1, 2, -1] / sqrt(6)
    inv_len = 1.0 / math.sqrt(6.0)
    normal_lps = [1.0 * inv_len, 2.0 * inv_len, -1.0 * inv_len]
    origin_lps = [-11.0, 12.0, 2.0]

    payload, out_dir = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=origin_lps, normal_lps=normal_lps, out_subdir="oblique"
    )
    res = run_spatial_split_by_plane_operation(payload)

    pos_mask = _decode_staged_result_mask(out_dir, res["positiveSegment"], dims)
    neg_mask = _decode_staged_result_mask(out_dir, res["negativeSegment"], dims)
    ref_pos, ref_neg, ref_on_plane = _brute_force_split(
        mask, grid, tuple(origin_lps), tuple(normal_lps)
    )

    assert np.array_equal(pos_mask, ref_pos)
    assert np.array_equal(neg_mask, ref_neg)
    assert res["voxelVolumeMm3"] == pytest.approx(0.75)
    assert res["conservation"]["sourceVolumeMm3"] == pytest.approx(288.0)
    assert res["conservation"]["onPlaneVoxelCount"] == ref_on_plane
    assert res["conservation"]["positiveVoxelCount"] + res["conservation"]["negativeVoxelCount"] == 384
    assert res["conservation"]["positiveVolumeMm3"] + res["conservation"]["negativeVolumeMm3"] == pytest.approx(288.0)
    assert res["conservation"]["unionEqualsSource"] is True
    assert res["conservation"]["intersectionVoxelCount"] == 0


def test_split_empty_source_object(tmp_path: pathlib.Path) -> None:
    dims = (8, 8, 6)
    grid = _make_grid(dims=dims)
    mask = np.zeros((6, 8, 8), dtype=np.uint8)
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-empty", segment_number=1, label="Empty"
    )

    payload, out_dir = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[0.0, 0.0, 1.0], out_subdir="empty"
    )
    res = run_spatial_split_by_plane_operation(payload)
    assert res["conservation"]["sourceVoxelCount"] == 0
    assert res["conservation"]["positiveVoxelCount"] == 0
    assert res["conservation"]["negativeVoxelCount"] == 0
    assert res["conservation"]["onPlaneVoxelCount"] == 0
    assert res["conservation"]["positiveGeometricRatio"] is None
    assert res["conservation"]["negativeGeometricRatio"] is None
    assert res["conservation"]["positiveGeometricPercent"] is None
    assert res["conservation"]["negativeGeometricPercent"] is None
    assert res["conservation"]["unionEqualsSource"] is True
    assert res["positiveSegment"]["checkpointManifest"]["empty"] is True
    assert res["negativeSegment"]["checkpointManifest"]["empty"] is True
    assert res["positiveSegment"]["stagedCheckpointFileName"] is None
    assert res["negativeSegment"]["stagedCheckpointFileName"] is None
    assert (out_dir / res["stagedReportFileName"]).is_file()


def test_split_rejects_zero_normal_non_unit_normal_and_frame_mismatch(tmp_path: pathlib.Path) -> None:
    dims = (8, 8, 6)
    grid = _make_grid(dims=dims, frame_id="frame-real-A")
    mask = np.zeros((6, 8, 8), dtype=np.uint8)
    mask[1:4, 1:4, 1:4] = 1
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-obj", segment_number=1, label="Obj"
    )

    # Zero normal
    p_zero, out_zero = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[0.0, 0.0, 0.0], out_subdir="err-zero"
    )
    with pytest.raises(SpatialSplitError) as exc_zero:
        run_spatial_split_by_plane_operation(p_zero)
    assert exc_zero.value.code == "INVALID_ARGUMENT"
    assert exc_zero.value.details and exc_zero.value.details["reason"] == "ZERO_PLANE_NORMAL"
    assert not out_zero.exists()

    # Near-zero normal
    p_tiny, out_tiny = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[1e-12, 0.0, 0.0], out_subdir="err-tiny"
    )
    with pytest.raises(SpatialSplitError) as exc_tiny:
        run_spatial_split_by_plane_operation(p_tiny)
    assert exc_tiny.value.code == "INVALID_ARGUMENT"
    assert exc_tiny.value.details and exc_tiny.value.details["reason"] == "ZERO_PLANE_NORMAL"
    assert not out_tiny.exists()

    # Non-unit normal
    p_non_unit, out_non_unit = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[2.0, 0.0, 0.0], out_subdir="err-nonunit"
    )
    with pytest.raises(SpatialSplitError) as exc_non_unit:
        run_spatial_split_by_plane_operation(p_non_unit)
    assert exc_non_unit.value.code == "INVALID_ARGUMENT"
    assert exc_non_unit.value.details and exc_non_unit.value.details["reason"] == "NON_UNIT_PLANE_NORMAL"
    assert not out_non_unit.exists()

    # NaN normal
    p_nan, out_nan = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[float("nan"), 0.0, 1.0], out_subdir="err-nan"
    )
    with pytest.raises(SpatialSplitError) as exc_nan:
        run_spatial_split_by_plane_operation(p_nan)
    assert exc_nan.value.code == "INVALID_ARGUMENT"
    assert not out_nan.exists()

    # Frame mismatch
    p_frame, out_frame = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[1.0, 0.0, 0.0],
        out_subdir="err-frame", frame_id="frame-wrong-B",
    )
    with pytest.raises(SpatialSplitError) as exc_frame:
        run_spatial_split_by_plane_operation(p_frame)
    assert exc_frame.value.code == "SPATIAL_MISMATCH"
    assert exc_frame.value.details and exc_frame.value.details["reason"] == "FRAME_ID_MISMATCH"
    assert not out_frame.exists()

    # Non-LPS coordinateSystem
    p_ras, out_ras = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[1.0, 0.0, 0.0], out_subdir="err-ras"
    )
    p_ras["planeCoordinateSystem"] = "RAS"
    with pytest.raises(SpatialSplitError) as exc_ras:
        run_spatial_split_by_plane_operation(p_ras)
    assert exc_ras.value.code == "SPATIAL_MISMATCH"
    assert not out_ras.exists()


def test_split_enforces_worker_memory_budget_before_allocation(tmp_path: pathlib.Path) -> None:
    dims = (64, 64, 32)
    grid = _make_grid(dims=dims)
    mask = np.zeros((32, 64, 64), dtype=np.uint8)
    mask[2:30, 4:60, 4:60] = 1
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-big", segment_number=1, label="Big"
    )

    payload, out_dir = _make_base_payload(
        tmp_path,
        grid,
        src_seg,
        origin_lps=[0.0, 0.0, 0.0],
        normal_lps=[1.0, 0.0, 0.0],
        out_subdir="err-budget",
        limits={
            "maxMemoryBytes": 64 * 1024,
            "reservedInteractiveBytes": 48 * 1024,  # only 16 KiB available!
        },
    )
    with pytest.raises(SpatialSplitError) as exc_info:
        run_spatial_split_by_plane_operation(payload)
    assert exc_info.value.code == "LIMIT_EXCEEDED"
    assert exc_info.value.details and exc_info.value.details["reason"] == "RESOURCE_BUDGET_EXCEEDED"
    assert exc_info.value.suggestions and len(exc_info.value.suggestions) >= 1
    assert not out_dir.exists() or list(out_dir.iterdir()) == []
    assert not _has_leaked_path(exc_info.value.to_error_dict())


def test_split_cancellation_leaves_zero_staged_files(tmp_path: pathlib.Path) -> None:
    dims = (16, 16, 16)
    grid = _make_grid(dims=dims)
    mask = np.zeros((16, 16, 16), dtype=np.uint8)
    mask[1:15, 1:15, 1:15] = 1
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-cancel", segment_number=1, label="Cancel"
    )

    payload, out_dir = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[0.0, 0.0, 0.0], normal_lps=[0.0, 0.0, 1.0], out_subdir="cancel-run"
    )

    checks = {"count": 0}

    def _cancel_mid_flight() -> bool:
        checks["count"] += 1
        return checks["count"] >= 3

    with pytest.raises(SpatialSplitError) as exc_info:
        run_spatial_split_by_plane_operation(payload, is_cancelled=_cancel_mid_flight)
    assert exc_info.value.code == "CANCELLED"
    assert not out_dir.exists() or list(out_dir.iterdir()) == []


def test_split_protocol_dispatch_and_no_eager_heavy_imports(tmp_path: pathlib.Path) -> None:
    dims = (8, 8, 6)
    grid = _make_grid(dims=dims)
    mask = np.zeros((6, 8, 8), dtype=np.uint8)
    mask[1:5, 1:7, 1:7] = 1
    src_seg = _stage_segment(
        tmp_path, grid, mask, segment_id="seg-1-proto", segment_number=1, label="Proto"
    )

    payload, _ = _make_base_payload(
        tmp_path, grid, src_seg, origin_lps=[-7.0, -17.0, 8.0], normal_lps=[1.0, 0.0, 0.0], out_subdir="proto-out"
    )
    had_vtk = "vtk" in sys.modules or "vtkmodules" in sys.modules
    had_sitk = "SimpleITK" in sys.modules

    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-split-1",
            "type": "operation",
            "operation": "spatial.splitByPlane",
            "payload": payload,
        }
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["operation"] == "spatial.splitByPlane"
    assert resp["result"]["conservation"]["unionEqualsSource"] is True
    assert not _has_leaked_path(resp)

    if not had_vtk:
        assert "vtk" not in sys.modules and "vtkmodules" not in sys.modules
    if not had_sitk:
        assert "SimpleITK" not in sys.modules
