"""Tests for spatial.volume engine and stdio JSONL worker protocol (MS-27 / SP-01.a)."""

from __future__ import annotations

import hashlib
import json
import math
import pathlib
import subprocess
import sys
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.spatial_compute import (
    SPATIAL_VOLUME_ALGORITHM_ID,
    SPATIAL_VOLUME_ALGORITHM_VERSION,
    SPATIAL_VOLUME_DEFINITION,
    SPATIAL_VOLUME_TOLERANCE_MM3,
    SpatialComputeError,
    run_spatial_volume_operation,
)


def _make_grid(
    dims_xyz: list[int],
    voxel_to_world: list[float],
    *,
    frame_id: str = "frame-t2-phantom",
    dtype: str = "uint8",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": dims_xyz,
        "voxelToWorld": voxel_to_world,
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _stage_segment_checkpoint(
    root: pathlib.Path,
    *,
    name: str,
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    segment_id: str,
    segment_number: int,
    label: str,
) -> dict[str, Any]:
    manifest, payload_bytes = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=label,
        codec="zstd",
        compression_level=1,
        chunk_depth_z=8,
    )
    if manifest["empty"]:
        ckpt_path = None
        asset_id = None
    else:
        ckpt_file = root / f"{name}.d05.zst"
        ckpt_file.write_bytes(payload_bytes)
        ckpt_path = str(ckpt_file)
        asset_id = f"sha256-{hashlib.sha256(payload_bytes).hexdigest()}"

    return {
        "segmentId": segment_id,
        "segmentNumber": segment_number,
        "label": label,
        "segmentationType": "BINARY",
        "maskRepresentation": "d05-binary-checkpoint",
        "checkpointAssetId": asset_id,
        "checkpointPayloadPath": ckpt_path,
        "checkpointManifest": manifest,
        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
    }


def _run_worker_jsonl(
    messages: list[dict[str, Any]],
    *,
    env: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], str, int]:
    stdin_text = "".join(json.dumps(m, separators=(",", ":")) + "\n" for m in messages)
    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.worker"],
        input=stdin_text,
        text=True,
        capture_output=True,
        env=env,
        timeout=30,
        check=False,
    )
    parsed_stdout = [
        json.loads(line)
        for line in proc.stdout.splitlines()
        if line.strip()
    ]
    return parsed_stdout, proc.stderr, proc.returncode


def test_t2_480_voxel_solid_block_exact_360_mm3_axis_aligned_and_oblique(
    tmp_path: pathlib.Path,
) -> None:
    """T2 mathematical phantom: 10x8x6 solid block with 0.5x0.75x2.0 mm spacing = 480 vox = 360.0 mm^3 = 0.36 mL."""
    # Axis-aligned anisotropic grid: 0.5 x 0.75 x 2.0 mm -> det = +0.75 mm^3
    grid_axis = _make_grid(
        [16, 14, 12],
        [
            0.5, 0.0, 0.0, -10.0,
            0.0, 0.75, 0.0, 20.0,
            0.0, 0.0, 2.0, -30.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    )
    mask_zyx = np.zeros((12, 14, 16), dtype=np.uint8)
    mask_zyx[2:8, 3:11, 4:14] = 1  # 6 * 8 * 10 = 480 voxels (non-byte-multiple width lx=10!)

    seg_entry = _stage_segment_checkpoint(
        tmp_path,
        name="t2_axis",
        mask_zyx=mask_zyx,
        grid=grid_axis,
        segment_id="seg-1-t2-block",
        segment_number=1,
        label="T2 Solid Block",
    )

    out_axis = tmp_path / "out_axis"
    res_axis = run_spatial_volume_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-t2", "revision": 1},
            "grid": grid_axis,
            "segmentationType": "BINARY",
            "segments": [seg_entry],
            "outputDir": str(out_axis),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_axis),
        }
    )

    assert res_axis["algorithmId"] == SPATIAL_VOLUME_ALGORITHM_ID
    assert res_axis["algorithmVersion"] == SPATIAL_VOLUME_ALGORITHM_VERSION
    assert res_axis["definition"] == SPATIAL_VOLUME_DEFINITION
    assert res_axis["toleranceMm3"] == SPATIAL_VOLUME_TOLERANCE_MM3
    assert math.isclose(res_axis["affineDeterminant"], 0.75, abs_tol=1e-12)
    assert math.isclose(res_axis["voxelVolumeMm3"], 0.75, abs_tol=1e-12)
    assert res_axis["totalMeasuredSegments"] == 1

    seg_res = res_axis["segments"][0]
    assert seg_res["segmentId"] == "seg-1-t2-block"
    assert seg_res["voxelCount"] == 480
    assert math.isclose(seg_res["voxelVolumeMm3"], 0.75, abs_tol=1e-12)
    assert math.isclose(seg_res["volumeMm3"], 360.0, abs_tol=1e-12)
    assert math.isclose(seg_res["volumeMl"], 0.36, abs_tol=1e-12)
    assert seg_res["bboxIjk"] == [4, 14, 3, 11, 2, 8]
    assert seg_res["isEmpty"] is False

    # Verify staged JSON output matches declared SHA-256 and byteLength
    staged_file = out_axis / res_axis["stagedResultFileName"]
    assert staged_file.is_file()
    staged_bytes = staged_file.read_bytes()
    assert len(staged_bytes) == res_axis["stagedResultByteLength"]
    assert hashlib.sha256(staged_bytes).hexdigest() == res_axis["stagedResultSha256"]

    # Oblique rotated + Z-flipped affine with identical |det| = 0.75 mm^3 (det = -0.75)
    # R = [[0.6, -0.8, 0], [0.8, 0.6, 0], [0, 0, -1]] * diag(0.5, 0.75, 2.0)
    grid_oblique = _make_grid(
        [16, 14, 12],
        [
            0.6 * 0.5, -0.8 * 0.75, 0.0, 12.5,
            0.8 * 0.5,  0.6 * 0.75, 0.0, -7.25,
            0.0,        0.0,       -2.0, 50.0,
            0.0,        0.0,        0.0, 1.0,
        ],
        frame_id="frame-t2-oblique",
    )
    seg_oblique = _stage_segment_checkpoint(
        tmp_path,
        name="t2_oblique",
        mask_zyx=mask_zyx,
        grid=grid_oblique,
        segment_id="seg-1-t2-oblique",
        segment_number=1,
        label="T2 Oblique Block",
    )
    out_oblique = tmp_path / "out_oblique"
    res_oblique = run_spatial_volume_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-t2-oblique", "revision": 2},
            "grid": grid_oblique,
            "segmentationType": "BINARY",
            "segments": [seg_oblique],
            "outputDir": str(out_oblique),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_oblique),
        }
    )
    assert math.isclose(res_oblique["affineDeterminant"], -0.75, abs_tol=1e-12)
    assert math.isclose(res_oblique["voxelVolumeMm3"], 0.75, abs_tol=1e-12)
    assert res_oblique["segments"][0]["voxelCount"] == 480
    assert math.isclose(res_oblique["segments"][0]["volumeMm3"], 360.0, abs_tol=1e-12)
    assert math.isclose(res_oblique["segments"][0]["volumeMl"], 0.36, abs_tol=1e-12)


def test_empty_segment_and_overlapping_segments_measured_independently(
    tmp_path: pathlib.Path,
) -> None:
    """Empty segment returns exact 0; overlapping objects count shared voxels independently."""
    grid = _make_grid(
        [15, 13, 20],
        [
            1.0, 0.0, 0.0, 0.0,
            0.0, 2.0, 0.0, 0.0,
            0.0, 0.0, 1.5, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    )  # voxelVolumeMm3 = 3.0 mm^3

    # Segment 1: 5x5x10 = 250 voxels (spans multiple 8-slice Z chunks!)
    mask_a = np.zeros((20, 13, 15), dtype=np.uint8)
    mask_a[2:12, 2:7, 1:6] = 1

    # Segment 2: overlaps Segment 1 completely on [4:10, 3:6, 2:5] (6*3*3 = 54 overlapping) + extra voxels
    mask_b = np.zeros((20, 13, 15), dtype=np.uint8)
    mask_b[4:10, 3:6, 2:5] = 1  # 54 voxels inside A
    mask_b[12:18, 8:11, 10:13] = 1  # 6*3*3 = 54 voxels outside A -> total 108

    # Segment 3: completely empty
    mask_empty = np.zeros((20, 13, 15), dtype=np.uint8)

    seg_a = _stage_segment_checkpoint(
        tmp_path,
        name="seg_a",
        mask_zyx=mask_a,
        grid=grid,
        segment_id="seg-1-liver",
        segment_number=1,
        label="Liver",
    )
    seg_b = _stage_segment_checkpoint(
        tmp_path,
        name="seg_b",
        mask_zyx=mask_b,
        grid=grid,
        segment_id="seg-2-tumor",
        segment_number=2,
        label="Tumor",
    )
    seg_e = _stage_segment_checkpoint(
        tmp_path,
        name="seg_empty",
        mask_zyx=mask_empty,
        grid=grid,
        segment_id="seg-3-empty",
        segment_number=3,
        label="EmptyLesion",
    )

    out_dir = tmp_path / "out_overlap"
    progress_events: list[tuple[int, str, str]] = []
    stderr_lines: list[str] = []

    res = run_spatial_volume_operation(
        {
            "schemaVersion": 1,
            "sourceSegmentation": {"id": "seg-multi", "revision": 3},
            "grid": grid,
            "segmentationType": "BINARY",
            "segments": [seg_a, seg_b, seg_e],
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        },
        emit_progress=lambda pct, phase, msg: progress_events.append((pct, phase, msg)),
        emit_stderr=stderr_lines.append,
    )

    assert res["totalMeasuredSegments"] == 3
    by_id = {s["segmentId"]: s for s in res["segments"]}

    # Overlapping voxels counted in BOTH Liver and Tumor independently!
    assert by_id["seg-1-liver"]["voxelCount"] == 250
    assert math.isclose(by_id["seg-1-liver"]["volumeMm3"], 750.0, abs_tol=1e-12)
    assert math.isclose(by_id["seg-1-liver"]["volumeMl"], 0.75, abs_tol=1e-12)
    assert by_id["seg-1-liver"]["isEmpty"] is False

    assert by_id["seg-2-tumor"]["voxelCount"] == 108
    assert math.isclose(by_id["seg-2-tumor"]["volumeMm3"], 324.0, abs_tol=1e-12)
    assert math.isclose(by_id["seg-2-tumor"]["volumeMl"], 0.324, abs_tol=1e-12)
    assert by_id["seg-2-tumor"]["isEmpty"] is False

    # Empty object returns exact zero
    assert by_id["seg-3-empty"]["voxelCount"] == 0
    assert by_id["seg-3-empty"]["volumeMm3"] == 0.0
    assert by_id["seg-3-empty"]["volumeMl"] == 0.0
    assert by_id["seg-3-empty"]["bboxIjk"] is None
    assert by_id["seg-3-empty"]["isEmpty"] is True
    assert by_id["seg-3-empty"]["sourceCheckpointAssetId"] is None

    # Real progress emitted monotonically 0 -> 100 and diagnostics emitted to stderr
    assert len(progress_events) >= 5
    assert progress_events[0][0] == 0
    assert progress_events[-1][0] == 100
    assert all(
        progress_events[i][0] <= progress_events[i + 1][0]
        for i in range(len(progress_events) - 1)
    )
    assert any("spatial.volume start" in line for line in stderr_lines)
    assert any("spatial.volume completed" in line for line in stderr_lines)


def test_worker_stdio_jsonl_progress_and_stderr_isolation(
    tmp_path: pathlib.Path,
) -> None:
    """Verify spatial.volume over real stdio JSONL worker emits structured progress on stdout & logs on stderr."""
    grid = _make_grid(
        [10, 8, 6],
        [
            0.5, 0.0, 0.0, 0.0,
            0.0, 0.75, 0.0, 0.0,
            0.0, 0.0, 2.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    )
    mask = np.ones((6, 8, 10), dtype=np.uint8)
    seg = _stage_segment_checkpoint(
        tmp_path,
        name="stdio_t2",
        mask_zyx=mask,
        grid=grid,
        segment_id="seg-1-full",
        segment_number=1,
        label="FullBlock",
    )
    out_dir = tmp_path / "stdio_out"

    messages, stderr_text, exit_code = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "vol-req-1",
                "type": "operation",
                "operation": "spatial.volume",
                "payload": {
                    "schemaVersion": 1,
                    "sourceSegmentation": {"id": "seg-stdio", "revision": 1},
                    "grid": grid,
                    "segmentationType": "BINARY",
                    "segments": [seg],
                    "outputDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "shutdown-1", "type": "shutdown"},
        ]
    )

    assert exit_code == 0
    progress_msgs = [m for m in messages if m.get("type") == "progress" and m.get("id") == "vol-req-1"]
    final_msgs = [m for m in messages if m.get("id") == "vol-req-1" and m.get("type") != "progress"]

    assert len(progress_msgs) >= 3
    assert progress_msgs[0]["progress"] == 0
    assert progress_msgs[-1]["progress"] == 100
    assert len(final_msgs) == 1
    final = final_msgs[0]
    assert final["ok"] is True
    assert final["operation"] == "spatial.volume"
    assert final["result"]["segments"][0]["voxelCount"] == 480
    assert math.isclose(final["result"]["segments"][0]["volumeMm3"], 360.0, abs_tol=1e-12)
    assert math.isclose(final["result"]["segments"][0]["volumeMl"], 0.36, abs_tol=1e-12)

    # Diagnostic logs appear strictly on stderr, never as raw text on stdout
    assert "[spatial-worker] spatial.volume start" in stderr_text
    assert "[spatial-worker] spatial.volume completed" in stderr_text


def test_rejects_singular_non_regular_unstandardized_and_non_patient_grids(
    tmp_path: pathlib.Path,
) -> None:
    """Singular, non-regular, unstandardized, or non-patient grids are rejected with SPATIAL_MISMATCH."""
    base_grid = _make_grid(
        [8, 8, 4],
        [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    )
    mask = np.zeros((4, 8, 8), dtype=np.uint8)
    mask[1:3, 1:3, 1:3] = 1
    seg = _stage_segment_checkpoint(
        tmp_path,
        name="valid_seg",
        mask_zyx=mask,
        grid=base_grid,
        segment_id="seg-1",
        segment_number=1,
        label="Obj1",
    )
    out_dir = tmp_path / "reject_out"

    # 1. Singular 3x3 linear block (det == 0)
    singular_grid = {
        **base_grid,
        "voxelToWorld": [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 0.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    }
    with pytest.raises(SpatialComputeError) as exc_sing:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": singular_grid,
                "segmentationType": "BINARY",
                "segments": [seg],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_sing.value.code == "SPATIAL_MISMATCH"
    assert exc_sing.value.details and exc_sing.value.details["reason"] == "SINGULAR_AFFINE"

    # 2. Explicitly non-regular grid (irregularSlices / gridKind='irregular')
    irregular_grid = {**base_grid, "gridKind": "irregular"}
    with pytest.raises(SpatialComputeError) as exc_irreg:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": irregular_grid,
                "segmentationType": "BINARY",
                "segments": [seg],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_irreg.value.code == "SPATIAL_MISMATCH"
    assert exc_irreg.value.details and exc_irreg.value.details["reason"] == "NON_REGULAR_GRID"

    # 3. Unstandardized grid
    unstandardized_grid = {**base_grid, "standardized": False}
    with pytest.raises(SpatialComputeError) as exc_unstd:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": unstandardized_grid,
                "segmentationType": "BINARY",
                "segments": [seg],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_unstd.value.code == "SPATIAL_MISMATCH"
    assert exc_unstd.value.details and exc_unstd.value.details["reason"] == "UNSTANDARDIZED_GRID"

    # 4. Non-patient (slide pixel) spatial reference
    slide_grid = {
        **base_grid,
        "spatial": {
            "kind": "slide",
            "slideId": "slide-1",
            "scanRevision": 1,
            "coordinateSystem": "level0-pixel",
            "unit": "pixel",
        },
    }
    with pytest.raises(SpatialComputeError) as exc_slide:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": slide_grid,
                "segmentationType": "BINARY",
                "segments": [seg],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_slide.value.code == "SPATIAL_MISMATCH"
    assert exc_slide.value.details and exc_slide.value.details["reason"] == "NON_PATIENT_SPATIAL_REFERENCE"


def test_rejects_fractional_and_non_binary_masks(tmp_path: pathlib.Path) -> None:
    """Fractional or non-binary mask representations are strictly rejected with UNSUPPORTED_FORMAT."""
    grid = _make_grid(
        [8, 8, 4],
        [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    )
    mask = np.zeros((4, 8, 8), dtype=np.uint8)
    mask[0:2, 0:2, 0:2] = 1
    seg = _stage_segment_checkpoint(
        tmp_path,
        name="frac_seg",
        mask_zyx=mask,
        grid=grid,
        segment_id="seg-1",
        segment_number=1,
        label="FractionalObj",
    )
    out_dir = tmp_path / "frac_out"

    # 1. Top-level segmentationType == "FRACTIONAL"
    with pytest.raises(SpatialComputeError) as exc_top:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-frac", "revision": 1},
                "grid": grid,
                "segmentationType": "FRACTIONAL",
                "segments": [seg],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_top.value.code == "UNSUPPORTED_FORMAT"
    assert exc_top.value.details and exc_top.value.details["reason"] == "UNSUPPORTED_SEGMENTATION_TYPE"

    # 2. Per-segment fractional representation
    seg_frac_rep = {**seg, "maskRepresentation": "fractional-probability-f32"}
    with pytest.raises(SpatialComputeError) as exc_rep:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-frac", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segments": [seg_frac_rep],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_rep.value.code == "UNSUPPORTED_FORMAT"
    assert exc_rep.value.details and exc_rep.value.details["reason"] == "UNSUPPORTED_MASK_REPRESENTATION"


def test_rejects_corrupt_checkpoint_and_sandbox_escape(tmp_path: pathlib.Path) -> None:
    """Tampered checkpoint bytes fail with CORRUPT_ASSET; path escape fails with PERMISSION_DENIED without leaking paths."""
    grid = _make_grid(
        [8, 8, 4],
        [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ],
    )
    mask = np.zeros((4, 8, 8), dtype=np.uint8)
    mask[0:2, 0:2, 0:2] = 1
    seg = _stage_segment_checkpoint(
        tmp_path,
        name="corrupt_seg",
        mask_zyx=mask,
        grid=grid,
        segment_id="seg-1",
        segment_number=1,
        label="TamperedObj",
    )

    # 1. Sandbox escape on outputDir -> PERMISSION_DENIED, no host path in message
    sandbox_in = tmp_path / "sandbox_only"
    sandbox_in.mkdir()
    outside_out = tmp_path / "outside"
    with pytest.raises(SpatialComputeError) as exc_perm:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segments": [seg],
                "outputDir": str(outside_out),
                "allowedOutputRoot": str(sandbox_in),
            }
        )
    assert exc_perm.value.code == "PERMISSION_DENIED"
    assert str(tmp_path) not in exc_perm.value.message

    # 2. Flip a byte in the checkpoint file -> CORRUPT_ASSET
    ckpt_file = pathlib.Path(seg["checkpointPayloadPath"])
    raw = bytearray(ckpt_file.read_bytes())
    raw[-1] ^= 0xFF
    ckpt_file.write_bytes(bytes(raw))

    out_dir = tmp_path / "corrupt_out"
    with pytest.raises(SpatialComputeError) as exc_corrupt:
        run_spatial_volume_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segments": [seg],
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_corrupt.value.code == "CORRUPT_ASSET"
