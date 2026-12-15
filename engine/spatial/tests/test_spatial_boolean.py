"""Comprehensive unit & protocol tests for MS-49 binary boolean set ops & 3D connected components."""

from __future__ import annotations

import json
import pathlib
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.dicom_decode import compute_canonical_logical_mask_sha256
from medical_spatial_engine.mask_codec import decode_full_mask, encode_mask_checkpoint
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.spatial_boolean import (
    CONNECTIVITY_RULE_DESCRIPTIONS,
    SEGMENTATION_BOOLEAN_ALGORITHM_ID,
    SEGMENTATION_COMPONENTS_ALGORITHM_ID,
    SpatialBooleanError,
    compare_regular_grids,
    label_connected_components_3d,
    run_segmentation_boolean_operation,
    run_segmentation_components_operation,
)


def _make_grid(
    dims: tuple[int, int, int] = (16, 16, 12),
    *,
    frame_id: str = "frame-ms49-test",
    origin: tuple[float, float, float] = (-10.0, 20.0, 5.0),
    spacing: tuple[float, float, float] = (0.75, 0.75, 2.0),
) -> dict[str, Any]:
    nx, ny, nz = dims
    sx, sy, sz = spacing
    ox, oy, oz = origin
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [
            sx, 0.0, 0.0, ox,
            0.0, sy, 0.0, oy,
            0.0, 0.0, sz, oz,
            0.0, 0.0, 0.0, 1.0,
        ],
        "storageOrder": "x-fastest",
        "dtype": "uint8",
    }


def _stage_segment(
    tmp_path: pathlib.Path,
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    *,
    seg_id: str,
    seg_num: int,
    label: str,
) -> dict[str, Any]:
    manifest, payload_bytes = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=seg_num,
        segment_label=label,
    )
    payload_path: str | None = None
    if not manifest["empty"]:
        file_path = tmp_path / f"{seg_id}.ckpt.bin"
        file_path.write_bytes(payload_bytes)
        payload_path = str(file_path)
    return {
        "segmentId": seg_id,
        "segmentNumber": seg_num,
        "label": label,
        "segmentationType": "BINARY",
        "checkpointAssetId": None if manifest["empty"] else f"asset-{seg_id}",
        "checkpointPayloadPath": payload_path,
        "checkpointManifest": manifest,
        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
    }


def _brute_force_boolean(
    left: np.ndarray,
    right: np.ndarray,
    op: str,
) -> np.ndarray:
    """Independent voxel-by-voxel loop reference implementation (T2)."""
    nz, ny, nx = left.shape
    out = np.zeros((nz, ny, nx), dtype=np.uint8)
    for z in range(nz):
        for y in range(ny):
            for x in range(nx):
                a = 1 if left[z, y, x] > 0 else 0
                b = 1 if right[z, y, x] > 0 else 0
                if op == "union":
                    out[z, y, x] = 1 if (a == 1 or b == 1) else 0
                elif op == "intersect":
                    out[z, y, x] = 1 if (a == 1 and b == 1) else 0
                elif op == "subtract":
                    out[z, y, x] = 1 if (a == 1 and b == 0) else 0
                else:
                    raise ValueError(op)
    return out


def _decode_staged_result(
    out_dir: pathlib.Path,
    result_segment: dict[str, Any],
) -> np.ndarray:
    manifest = result_segment["checkpointManifest"]
    fname = result_segment["stagedCheckpointFileName"]
    if fname is None:
        return decode_full_mask(manifest, b"")
    raw = (out_dir / fname).read_bytes()
    return decode_full_mask(manifest, raw)


def test_set_identity_matrix_against_independent_voxel_loops(tmp_path: pathlib.Path) -> None:
    """Verify overlapping, empty, identical, containment, and asymmetric reverse-difference identities."""
    grid = _make_grid((14, 12, 10), spacing=(0.8, 0.8, 1.5))
    nx, ny, nz = grid["dimensionsXYZ"]
    voxel_vol = 0.8 * 0.8 * 1.5

    # Masks:
    # A: box [2:8, 2:8, 2:7] -> 6*6*5 = 180 voxels
    mask_a = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_a[2:7, 2:8, 2:8] = 1

    # B: overlapping box [5:11, 4:10, 3:8] -> 6*6*5 = 180 voxels
    # Overlap A ∩ B: [5:8, 4:8, 3:7] -> 3*4*4 = 48 voxels
    mask_b = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_b[3:8, 4:10, 5:11] = 1

    # C: strictly contained inside A: [3:6, 3:6, 3:5] -> 3*3*2 = 18 voxels
    mask_c = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_c[3:5, 3:6, 3:6] = 1

    # E: all empty
    mask_e = np.zeros((nz, ny, nx), dtype=np.uint8)

    seg_a = _stage_segment(tmp_path, mask_a, grid, seg_id="seg-a", seg_num=1, label="RegionA")
    seg_b = _stage_segment(tmp_path, mask_b, grid, seg_id="seg-b", seg_num=2, label="RegionB")
    seg_c = _stage_segment(tmp_path, mask_c, grid, seg_id="seg-c", seg_num=3, label="RegionC")
    seg_e = _stage_segment(tmp_path, mask_e, grid, seg_id="seg-e", seg_num=4, label="Empty")

    cases: list[tuple[str, str, np.ndarray, dict[str, Any], np.ndarray, dict[str, Any]]] = [
        ("overlapping-union", "union", mask_a, seg_a, mask_b, seg_b),
        ("overlapping-intersect", "intersect", mask_a, seg_a, mask_b, seg_b),
        ("overlapping-sub-ab", "subtract", mask_a, seg_a, mask_b, seg_b),
        ("overlapping-sub-ba", "subtract", mask_b, seg_b, mask_a, seg_a),
        ("empty-union", "union", mask_a, seg_a, mask_e, seg_e),
        ("empty-intersect", "intersect", mask_a, seg_a, mask_e, seg_e),
        ("empty-sub-ea", "subtract", mask_e, seg_e, mask_a, seg_a),
        ("empty-sub-ae", "subtract", mask_a, seg_a, mask_e, seg_e),
        ("identical-union", "union", mask_a, seg_a, mask_a, seg_a),
        ("identical-intersect", "intersect", mask_a, seg_a, mask_a, seg_a),
        ("identical-sub", "subtract", mask_a, seg_a, mask_a, seg_a),
        ("contain-union", "union", mask_a, seg_a, mask_c, seg_c),
        ("contain-intersect", "intersect", mask_a, seg_a, mask_c, seg_c),
        ("contain-sub-ac", "subtract", mask_a, seg_a, mask_c, seg_c),
        ("contain-sub-ca", "subtract", mask_c, seg_c, mask_a, seg_a),
    ]

    results: dict[str, dict[str, Any]] = {}
    for case_name, op, left_arr, left_seg, right_arr, right_seg in cases:
        out_dir = tmp_path / f"out-{case_name}"
        res = run_segmentation_boolean_operation(
            {
                "schemaVersion": 1,
                "operation": op,
                "leftGrid": grid,
                "rightGrid": grid,
                "leftSegment": left_seg,
                "rightSegment": right_seg,
                "outputSegmentId": f"out-{case_name}",
                "outputSegmentNumber": 1,
                "outputSegmentLabel": case_name,
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
        assert res["status"] == "ok"
        assert res["algorithmId"] == SEGMENTATION_BOOLEAN_ALGORITHM_ID

        expected = _brute_force_boolean(left_arr, right_arr, op)
        decoded = _decode_staged_result(out_dir, res["resultSegment"])
        assert np.array_equal(decoded, expected), f"Mismatch in {case_name}"
        assert res["resultSegment"]["voxelCount"] == int(expected.sum())
        assert res["resultSegment"]["logicalMaskSha256"] == compute_canonical_logical_mask_sha256(expected)
        assert res["resultSegment"]["volumeMm3"] == pytest.approx(int(expected.sum()) * voxel_vol, abs=1e-5)
        results[case_name] = res["resultSegment"]

    # Verify algebraic set identities:
    # 1. Inclusion-Exclusion: |A ∪ B| == |A| + |B| - |A ∩ B|
    cnt_a = int(mask_a.sum())
    cnt_b = int(mask_b.sum())
    cnt_c = int(mask_c.sum())
    assert results["overlapping-union"]["voxelCount"] == cnt_a + cnt_b - results["overlapping-intersect"]["voxelCount"]
    assert results["overlapping-intersect"]["voxelCount"] == 48
    assert results["overlapping-union"]["voxelCount"] == 312
    # 2. Partitioning: |A \ B| + |A ∩ B| == |A| and |B \ A| + |A ∩ B| == |B|
    assert results["overlapping-sub-ab"]["voxelCount"] + results["overlapping-intersect"]["voxelCount"] == cnt_a
    assert results["overlapping-sub-ba"]["voxelCount"] + results["overlapping-intersect"]["voxelCount"] == cnt_b
    # 3. Asymmetric reverse difference: A \ B != B \ A (different logical digests!)
    assert results["overlapping-sub-ab"]["logicalMaskSha256"] != results["overlapping-sub-ba"]["logicalMaskSha256"]
    # 4. Empty identities: A ∪ ∅ = A, A ∩ ∅ = ∅, ∅ \ A = ∅, A \ ∅ = A
    assert results["empty-union"]["logicalMaskSha256"] == seg_a["sourceLogicalMaskSha256"]
    assert results["empty-intersect"]["voxelCount"] == 0
    assert results["empty-sub-ea"]["voxelCount"] == 0
    assert results["empty-sub-ae"]["logicalMaskSha256"] == seg_a["sourceLogicalMaskSha256"]
    # 5. Identical identities: A ∪ A = A, A ∩ A = A, A \ A = ∅
    assert results["identical-union"]["logicalMaskSha256"] == seg_a["sourceLogicalMaskSha256"]
    assert results["identical-intersect"]["logicalMaskSha256"] == seg_a["sourceLogicalMaskSha256"]
    assert results["identical-sub"]["voxelCount"] == 0
    # 6. Containment (C ⊂ A): A ∪ C = A, A ∩ C = C, C \ A = ∅, A \ C != ∅
    assert results["contain-union"]["logicalMaskSha256"] == seg_a["sourceLogicalMaskSha256"]
    assert results["contain-intersect"]["logicalMaskSha256"] == seg_c["sourceLogicalMaskSha256"]
    assert results["contain-sub-ca"]["voxelCount"] == 0
    assert results["contain-sub-ac"]["voxelCount"] == cnt_a - cnt_c


def test_grid_and_frame_mismatch_rejected_with_structured_diff(tmp_path: pathlib.Path) -> None:
    """Different frameId, different dimensions, and shifted origin/spacing must fail with SPATIAL_MISMATCH + gridDiff."""
    grid_a = _make_grid((12, 12, 8), frame_id="frame-A", origin=(0.0, 0.0, 0.0), spacing=(1.0, 1.0, 2.0))
    grid_diff_frame = _make_grid((12, 12, 8), frame_id="frame-B", origin=(0.0, 0.0, 0.0), spacing=(1.0, 1.0, 2.0))
    grid_diff_dims = _make_grid((14, 12, 8), frame_id="frame-A", origin=(0.0, 0.0, 0.0), spacing=(1.0, 1.0, 2.0))
    grid_diff_origin = _make_grid((12, 12, 8), frame_id="frame-A", origin=(0.5, 0.0, 0.0), spacing=(1.0, 1.0, 2.0))
    grid_diff_spacing = _make_grid((12, 12, 8), frame_id="frame-A", origin=(0.0, 0.0, 0.0), spacing=(1.0, 1.25, 2.0))

    with pytest.raises(SpatialBooleanError) as exc_frame:
        compare_regular_grids(grid_a, grid_diff_frame)
    assert exc_frame.value.code == "SPATIAL_MISMATCH"
    assert exc_frame.value.details["reason"] == "FRAME_ID_MISMATCH"
    assert exc_frame.value.details["gridDiff"]["frameIdMatch"] is False

    with pytest.raises(SpatialBooleanError) as exc_dims:
        compare_regular_grids(grid_a, grid_diff_dims)
    assert exc_dims.value.code == "SPATIAL_MISMATCH"
    assert exc_dims.value.details["reason"] == "GRID_DIMENSIONS_MISMATCH"
    assert exc_dims.value.details["gridDiff"]["dimensionsMatch"] is False

    with pytest.raises(SpatialBooleanError) as exc_orig:
        compare_regular_grids(grid_a, grid_diff_origin)
    assert exc_orig.value.code == "SPATIAL_MISMATCH"
    assert exc_orig.value.details["reason"] == "GRID_AFFINE_MISMATCH"
    assert exc_orig.value.details["gridDiff"]["originDeltaMm"] == pytest.approx(0.5, abs=1e-5)

    with pytest.raises(SpatialBooleanError) as exc_sp:
        compare_regular_grids(grid_a, grid_diff_spacing)
    assert exc_sp.value.code == "SPATIAL_MISMATCH"
    assert exc_sp.value.details["reason"] == "GRID_AFFINE_MISMATCH"
    assert exc_sp.value.details["gridDiff"]["maxSpacingDeltaMm"] == pytest.approx(0.25, abs=1e-5)

    # Ensure zero files staged when run_segmentation_boolean_operation rejects mismatched grids
    mask = np.zeros((8, 12, 12), dtype=np.uint8)
    mask[2:4, 2:4, 2:4] = 1
    seg_l = _stage_segment(tmp_path, mask, grid_a, seg_id="l", seg_num=1, label="L")
    seg_r = _stage_segment(tmp_path, mask, grid_diff_origin, seg_id="r", seg_num=1, label="R")
    out_dir = tmp_path / "should-remain-empty"
    with pytest.raises(SpatialBooleanError) as exc_op:
        run_segmentation_boolean_operation(
            {
                "schemaVersion": 1,
                "operation": "union",
                "leftGrid": grid_a,
                "rightGrid": grid_diff_origin,
                "leftSegment": seg_l,
                "rightSegment": seg_r,
                "outputSegmentId": "out",
                "outputSegmentNumber": 1,
                "outputSegmentLabel": "Out",
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_op.value.code == "SPATIAL_MISMATCH"
    assert not out_dir.exists()


def test_connectivity_6_18_26_adjacency_phantoms_and_c_shape_anchor(tmp_path: pathlib.Path) -> None:
    """Explicit 6-face vs 18-edge vs 26-corner phantoms + C-shaped component interior anchor."""
    grid = _make_grid((12, 12, 12), origin=(10.0, 20.0, 30.0), spacing=(1.0, 2.0, 3.0))
    nx, ny, nz = grid["dimensionsXYZ"]

    # 1. Face-touching pair: (2,2,2) and (3,2,2) -> dx=1, dy=0, dz=0
    face_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    face_mask[2, 2, 2] = 1
    face_mask[2, 2, 3] = 1
    assert int(label_connected_components_3d(face_mask, "6-face").max()) == 1
    assert int(label_connected_components_3d(face_mask, "18-edge").max()) == 1
    assert int(label_connected_components_3d(face_mask, "26-corner").max()) == 1

    # 2. Edge-only-touching pair: (2,2,2) and (3,3,2) -> dx=1, dy=1, dz=0 (dist^2 = 2)
    # 6-face => 2 components; 18-edge => 1 component; 26-corner => 1 component
    edge_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    edge_mask[2, 2, 2] = 1
    edge_mask[2, 3, 3] = 1
    assert int(label_connected_components_3d(edge_mask, "6-face").max()) == 2
    assert int(label_connected_components_3d(edge_mask, "18-edge").max()) == 1
    assert int(label_connected_components_3d(edge_mask, "26-corner").max()) == 1

    # Also test Z-X edge-only pair: (2,2,2) and (3,2,3) -> dx=1, dy=0, dz=1
    edge_zx_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    edge_zx_mask[2, 2, 2] = 1
    edge_zx_mask[3, 2, 3] = 1
    assert int(label_connected_components_3d(edge_zx_mask, "6-face").max()) == 2
    assert int(label_connected_components_3d(edge_zx_mask, "18-edge").max()) == 1
    assert int(label_connected_components_3d(edge_zx_mask, "26-corner").max()) == 1

    # 3. Corner-only-touching pair: (2,2,2) and (3,3,3) -> dx=1, dy=1, dz=1 (dist^2 = 3)
    # 6-face => 2 components; 18-edge => 2 components; 26-corner => 1 component
    corner_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    corner_mask[2, 2, 2] = 1
    corner_mask[3, 3, 3] = 1
    assert int(label_connected_components_3d(corner_mask, "6-face").max()) == 2
    assert int(label_connected_components_3d(corner_mask, "18-edge").max()) == 2
    assert int(label_connected_components_3d(corner_mask, "26-corner").max()) == 1

    # 4. Combined 3-voxel chain: A=(2,2,2), B=(3,3,2) [edge from A], C=(4,4,3) [corner from B]
    # 6-face => 3 components; 18-edge => 2 components ({A,B}, {C}); 26-corner => 1 component ({A,B,C})!
    chain_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    chain_mask[2, 2, 2] = 1
    chain_mask[2, 3, 3] = 1
    chain_mask[3, 4, 4] = 1
    seg_chain = _stage_segment(tmp_path, chain_mask, grid, seg_id="chain", seg_num=1, label="Chain3")

    counts_by_rule: dict[str, int] = {}
    for rule in ("6-face", "18-edge", "26-corner"):
        out_dir = tmp_path / f"cc-{rule}"
        res = run_segmentation_components_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-test", "revision": 1},
                "grid": grid,
                "segment": seg_chain,
                "connectivity": rule,
                "minVoxels": 1,
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
        assert res["status"] == "ok"
        assert res["algorithmId"] == SEGMENTATION_COMPONENTS_ALGORITHM_ID
        assert res["connectivityDescription"] == CONNECTIVITY_RULE_DESCRIPTIONS[rule]
        counts_by_rule[rule] = res["filteredComponentCount"]
        assert sum(c["voxelCount"] for c in res["components"]) == 3

    assert counts_by_rule == {"6-face": 3, "18-edge": 2, "26-corner": 1}

    # 5. C-shaped hollow component whose geometric centroid lies OUTSIDE foreground!
    c_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    # Draw a C-shape on z=5: top bar y=2 x=2..8, bottom bar y=8 x=2..8, left spine x=2 y=2..8
    c_mask[5, 2, 2:9] = 1
    c_mask[5, 8, 2:9] = 1
    c_mask[5, 2:9, 2] = 1
    # Add a separate small 2x2x1 island at z=9, y=0..2, x=0..2 (touches boundary!)
    c_mask[9, 0:2, 0:2] = 1

    seg_c = _stage_segment(tmp_path, c_mask, grid, seg_id="cshape", seg_num=1, label="CShape")
    out_dir_c = tmp_path / "cc-cshape"
    res_c = run_segmentation_components_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-c", "revision": 1},
            "grid": grid,
            "segment": seg_c,
            "connectivity": "6-face",
            "minVoxels": 1,
            "extractComponentRank": 2,
            "extractSegmentId": "cshape-comp-002",
            "extractSegmentNumber": 1,
            "extractSegmentLabel": "CShape Island",
            "outputDir": str(out_dir_c),
            "allowedRoot": str(tmp_path),
        }
    )
    assert res_c["totalComponentCount"] == 2
    comp1, comp2 = res_c["components"]
    assert comp1["rank"] == 1
    assert comp1["voxelCount"] == 19  # 7 + 7 + 5
    assert comp1["touchesBoundary"] is False
    # Centroid of C-shape is around (x~4.47, y=5.0, z=5.0), which is background (c_mask[5, 5, 4] == 0)!
    cx, cy, cz = comp1["centroidIjk"]
    assert c_mask[int(round(cz)), int(round(cy)), int(round(cx))] == 0
    # Anchor MUST lie strictly inside the C-shape foreground!
    ax, ay, az = comp1["anchorVoxelIjk"]
    assert c_mask[az, ay, ax] == 1
    # Verify exact anchorLPS == voxelToWorld @ [ax, ay, az, 1]
    assert comp1["anchorLPS"] == pytest.approx([10.0 + ax * 1.0, 20.0 + ay * 2.0, 30.0 + az * 3.0], abs=1e-5)

    # Second component is the 4-voxel boundary-touching island
    assert comp2["rank"] == 2
    assert comp2["voxelCount"] == 4
    assert comp2["touchesBoundary"] is True
    assert comp2["volumeMm3"] == pytest.approx(4 * 6.0, abs=1e-5)
    assert comp2["volumeMl"] == pytest.approx(4 * 6.0 / 1000.0, abs=1e-6)
    assert res_c["extractedComponentRank"] == 2
    assert res_c["extractedComponentId"] == "comp-002"
    ext = res_c["extractedSegment"]
    assert ext is not None
    assert ext["voxelCount"] == 4
    assert ext["logicalMaskSha256"] == comp2["componentMaskSha256"]
    decoded_ext = _decode_staged_result(out_dir_c, ext)
    expected_island = np.zeros((nz, ny, nx), dtype=np.uint8)
    expected_island[9, 0:2, 0:2] = 1
    assert np.array_equal(decoded_ext, expected_island)


def test_protocol_dispatch_for_boolean_and_components(tmp_path: pathlib.Path) -> None:
    """Verify JSONL protocol handle_message routes both operations and emits progress."""
    grid = _make_grid((10, 10, 8), spacing=(1.0, 1.0, 1.0))
    nx, ny, nz = grid["dimensionsXYZ"]
    mask_l = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_l[1:4, 1:4, 1:4] = 1
    mask_r = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_r[2:5, 2:5, 2:5] = 1
    seg_l = _stage_segment(tmp_path, mask_l, grid, seg_id="l", seg_num=1, label="L")
    seg_r = _stage_segment(tmp_path, mask_r, grid, seg_id="r", seg_num=2, label="R")

    progress_events: list[dict[str, Any]] = []
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "bool-1",
            "type": "operation",
            "operation": "segmentation.boolean",
            "payload": {
                "schemaVersion": 1,
                "operation": "subtract",
                "leftGrid": grid,
                "rightGrid": grid,
                "leftSegment": seg_l,
                "rightSegment": seg_r,
                "outputSegmentId": "l-minus-r",
                "outputSegmentNumber": 1,
                "outputSegmentLabel": "L minus R",
                "outputDir": str(tmp_path / "proto-bool"),
                "allowedRoot": str(tmp_path),
            },
        },
        emit_progress=progress_events.append,
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["operation"] == "segmentation.boolean"
    assert resp["result"]["resultSegment"]["voxelCount"] == 27 - 8
    assert len(progress_events) >= 2

    resp_cc, should_exit_cc = handle_message(
        {
            "schemaVersion": 1,
            "id": "cc-1",
            "type": "operation",
            "operation": "segmentation.components",
            "payload": {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segment": seg_l,
                "connectivity": "6-face",
                "minVoxels": 1,
                "outputDir": str(tmp_path / "proto-cc"),
                "allowedRoot": str(tmp_path),
            },
        }
    )
    assert should_exit_cc is False
    assert resp_cc["ok"] is True
    assert resp_cc["operation"] == "segmentation.components"
    assert resp_cc["result"]["filteredComponentCount"] == 1
    report_path = tmp_path / "proto-cc" / resp_cc["result"]["stagedReportFileName"]
    report_data = json.loads(report_path.read_text(encoding="utf-8"))
    assert report_data["totalComponentCount"] == 1


def test_components_edge_cases_empty_min_voxels_all_6_edge_directions_and_cancellation(
    tmp_path: pathlib.Path,
) -> None:
    """Verify empty mask components, minVoxels filtering, all 6 18-edge directions, fractional rejection, and cancel."""
    grid = _make_grid((12, 12, 12), spacing=(1.0, 1.0, 1.0))
    nx, ny, nz = grid["dimensionsXYZ"]

    # 1. Empty mask -> 0 components; requesting extractComponentRank=1 -> RESOURCE_NOT_FOUND
    empty_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    seg_empty = _stage_segment(tmp_path, empty_mask, grid, seg_id="empty", seg_num=1, label="Empty")
    res_empty = run_segmentation_components_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-e", "revision": 1},
            "grid": grid,
            "segment": seg_empty,
            "connectivity": "6-face",
            "minVoxels": 1,
            "outputDir": str(tmp_path / "cc-empty"),
            "allowedRoot": str(tmp_path),
        }
    )
    assert res_empty["totalComponentCount"] == 0
    assert res_empty["filteredComponentCount"] == 0
    assert res_empty["components"] == []

    with pytest.raises(SpatialBooleanError) as exc_rank:
        run_segmentation_components_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-e", "revision": 1},
                "grid": grid,
                "segment": seg_empty,
                "connectivity": "6-face",
                "minVoxels": 1,
                "extractComponentRank": 1,
                "outputDir": str(tmp_path / "cc-empty-rank"),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_rank.value.code == "RESOURCE_NOT_FOUND"
    assert exc_rank.value.details["reason"] == "COMPONENT_RANK_NOT_FOUND"

    # 2. All 6 edge-neighbor directions merge transitively in 18-edge, while a corner-only voxel stays separate
    # Start at (5,5,5) and place 6 edge-stepped voxels around it; plus one corner-only voxel at (1,1,1)-(2,2,2)
    star_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    star_mask[5, 5, 5] = 1
    for dz, dy, dx in [(0, 1, 1), (0, 1, -1), (1, 0, 1), (1, 0, -1), (1, 1, 0), (1, -1, 0)]:
        star_mask[5 + dz, 5 + dy, 5 + dx] = 1
    # Separate corner-only pair
    star_mask[1, 1, 1] = 1
    star_mask[2, 2, 2] = 1

    # In 18-edge: all 7 star voxels form 1 component (7 voxels), and the two corner-only voxels stay 2 separate 1-voxel components -> total 3!
    labels18 = label_connected_components_3d(star_mask, "18-edge")
    assert int(labels18.max()) == 3
    # In 26-corner: the corner pair merges -> total 2 components (7 voxels + 2 voxels)!
    labels26 = label_connected_components_3d(star_mask, "26-corner")
    assert int(labels26.max()) == 2

    # 3. minVoxels filtering excludes the 1-voxel components
    seg_star = _stage_segment(tmp_path, star_mask, grid, seg_id="star", seg_num=1, label="Star")
    res_filt = run_segmentation_components_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-s", "revision": 1},
            "grid": grid,
            "segment": seg_star,
            "connectivity": "18-edge",
            "minVoxels": 3,
            "outputDir": str(tmp_path / "cc-filt"),
            "allowedRoot": str(tmp_path),
        }
    )
    assert res_filt["totalComponentCount"] == 3
    assert res_filt["filteredComponentCount"] == 1
    assert res_filt["excludedComponentCount"] == 2
    assert res_filt["components"][0]["voxelCount"] == 7

    # 4. Fractional segmentation type rejected with UNSUPPORTED_FORMAT
    fractional_seg = {**seg_star, "segmentationType": "FRACTIONAL"}
    with pytest.raises(SpatialBooleanError) as exc_frac:
        run_segmentation_components_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-f", "revision": 1},
                "grid": grid,
                "segment": fractional_seg,
                "connectivity": "6-face",
                "outputDir": str(tmp_path / "cc-frac"),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_frac.value.code == "UNSUPPORTED_FORMAT"

    # 5. Cancellation callback raises CANCELLED cleanly
    with pytest.raises(SpatialBooleanError) as exc_cancel:
        run_segmentation_components_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-c", "revision": 1},
                "grid": grid,
                "segment": seg_star,
                "connectivity": "6-face",
                "outputDir": str(tmp_path / "cc-cancel"),
                "allowedRoot": str(tmp_path),
            },
            is_cancelled=lambda: True,
        )
    assert exc_cancel.value.code == "CANCELLED"


def test_pre_allocation_memory_budget_limit_exceeded_and_micro_ct_precision(
    tmp_path: pathlib.Path,
) -> None:
    """Verify LIMIT_EXCEEDED pre-allocation guards (0 staged files) and micro-CT non-zero volumeMl precision."""
    # 1. Pre-allocation LIMIT_EXCEEDED on boolean and components
    grid = _make_grid((16, 16, 12), spacing=(1.0, 1.0, 1.0))
    nx, ny, nz = grid["dimensionsXYZ"]
    mask_a = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_a[1:10, 1:14, 1:14] = 1
    seg_a = _stage_segment(tmp_path, mask_a, grid, seg_id="big-a", seg_num=1, label="BigA")

    tight_limits = {"maxMemoryBytes": 2048, "reservedInteractiveBytes": 1024}

    bool_out = tmp_path / "bool-oom"
    with pytest.raises(SpatialBooleanError) as exc_bool:
        run_segmentation_boolean_operation(
            {
                "schemaVersion": 1,
                "operation": "union",
                "leftGrid": grid,
                "rightGrid": grid,
                "leftSegment": seg_a,
                "rightSegment": seg_a,
                "outputSegmentId": "out-oom",
                "outputSegmentNumber": 1,
                "outputSegmentLabel": "OutOOM",
                "outputDir": str(bool_out),
                "allowedRoot": str(tmp_path),
                "limits": tight_limits,
            }
        )
    assert exc_bool.value.code == "LIMIT_EXCEEDED"
    assert exc_bool.value.details["reason"] == "RESOURCE_BUDGET_EXCEEDED"
    assert exc_bool.value.details["estimatedBytes"] > exc_bool.value.details["availableHeavyBytes"]
    assert exc_bool.value.suggestions
    assert not bool_out.exists()

    cc_out = tmp_path / "cc-oom"
    with pytest.raises(SpatialBooleanError) as exc_cc:
        run_segmentation_components_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-oom", "revision": 1},
                "grid": grid,
                "segment": seg_a,
                "connectivity": "18-edge",
                "minVoxels": 1,
                "outputDir": str(cc_out),
                "allowedRoot": str(tmp_path),
                "limits": tight_limits,
            }
        )
    assert exc_cc.value.code == "LIMIT_EXCEEDED"
    assert exc_cc.value.details["reason"] == "RESOURCE_BUDGET_EXCEEDED"
    assert exc_cc.value.details["estimatedBytes"] > exc_cc.value.details["availableHeavyBytes"]
    assert exc_cc.value.suggestions
    assert not cc_out.exists()

    # 2. High-resolution micro-CT grid: spacing 0.01 mm -> voxelVol = 1e-6 mm^3 -> 1 voxel = 1e-9 mL (must remain > 0!)
    micro_grid = _make_grid((8, 8, 8), spacing=(0.01, 0.01, 0.01))
    micro_mask = np.zeros((8, 8, 8), dtype=np.uint8)
    micro_mask[3, 3, 3] = 1
    seg_micro = _stage_segment(tmp_path, micro_mask, micro_grid, seg_id="micro", seg_num=1, label="Micro1")
    res_micro = run_segmentation_components_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-micro", "revision": 1},
            "grid": micro_grid,
            "segment": seg_micro,
            "connectivity": "6-face",
            "minVoxels": 1,
            "outputDir": str(tmp_path / "cc-micro"),
            "allowedRoot": str(tmp_path),
        }
    )
    assert res_micro["filteredComponentCount"] == 1
    comp = res_micro["components"][0]
    assert comp["volumeMm3"] == pytest.approx(1e-6, rel=1e-6)
    assert comp["volumeMl"] > 0.0
    assert comp["volumeMl"] == pytest.approx(1e-9, rel=1e-6)

