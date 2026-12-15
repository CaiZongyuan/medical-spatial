"""Public CLI and worker JSONL tests for VTK Flying Edges 3D surface reconstruction."""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.dicom_decode import contains_local_filesystem_path


def _run_surface_cli(
    args: list[str],
    *,
    env_override: dict[str, str] | None = None,
) -> tuple[int, dict[str, Any], str]:
    env = os.environ.copy()
    if env_override:
        env.update(env_override)
    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.surface_probe", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        check=False,
    )
    payload = json.loads(proc.stdout)
    return proc.returncode, payload, proc.stderr


def _run_worker_jsonl(
    messages: list[dict[str, Any]],
    *,
    env_override: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    env = os.environ.copy()
    if env_override:
        env.update(env_override)
    stdin_text = "\n".join(json.dumps(m) for m in messages) + "\n"
    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.worker"],
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        check=True,
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def _make_grid(
    dimensions_xyz: list[int],
    voxel_to_world: list[float],
    dtype: str = "uint8",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "synthetic-frame-surface-test",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": dimensions_xyz,
        "voxelToWorld": voxel_to_world,
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def test_solid_block_non_zero_origin_and_axis_flip_cli(tmp_path: pathlib.Path) -> None:
    """10x8x6 solid block at 0.5x0.75x2.0 mm with non-zero origin and X-axis flip (det < 0)."""
    # Full grid: 16x14x12, block occupies [3..13) x [2..10) x [4..10) -> 10x8x6 = 480 voxels
    nx, ny, nz = 16, 14, 12
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[4:10, 2:10, 3:13] = 1

    # X flipped (-0.5), Y +0.75, Z +2.0, origin (100.0, -50.0, 20.0)
    v2w = [
        -0.5, 0.0, 0.0, 100.0,
        0.0, 0.75, 0.0, -50.0,
        0.0, 0.0, 2.0, 20.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid([nx, ny, nz], v2w)

    mask_path = tmp_path / "block.u8.bin"
    mask_path.write_bytes(mask.tobytes())
    grid_path = tmp_path / "grid.json"
    grid_path.write_text(json.dumps(grid), encoding="utf-8")
    out_dir = tmp_path / "surface_out"
    report_path = tmp_path / "report.json"

    rc, res, _stderr = _run_surface_cli(
        [
            "--mask-file", str(mask_path),
            "--grid-json", str(grid_path),
            "--segment-number", "5",
            "--segment-label", "SolidBlock_Flipped",
            "--out-dir", str(out_dir),
            "--report", str(report_path),
            "--allowed-root", str(tmp_path),
        ]
    )
    assert rc == 0
    assert res["status"] == "ok"
    assert res["algorithm"] == "vtkFlyingEdges3D"
    assert res["emptyMask"] is False
    assert res["maskVoxelCount"] == 480
    assert res["maskVolumeMm3"] == pytest.approx(360.0, abs=1e-6)
    assert res["maskVolumeMl"] == pytest.approx(0.36, abs=1e-6)

    # Surface enclosed volume is positive (winding restored after det < 0) and distinct from mask volume
    assert res["surfaceEnclosedVolumeMm3"] > 340.0
    assert res["surfaceEnclosedVolumeMm3"] < res["maskVolumeMm3"]
    assert res["surfaceAreaMm2"] > 0.0
    assert res["degenerateTriangleCount"] == 0
    assert res["vertexCount"] > 0
    assert res["triangleCount"] > 0

    # Check crop geometry & flipped affine metadata
    crop = res["cropGeometry"]
    assert crop["croppedOffsetXYZ"] == [3, 2, 4]
    assert crop["croppedDimensionsXYZ"] == [10, 8, 6]
    assert crop["paddedOffsetXYZ"] == [2, 1, 3]
    assert crop["paddedDimensionsXYZ"] == [12, 10, 8]
    assert crop["affineDeterminantSign"] == -1
    assert crop["touchedGridBoundary"] is False
    assert crop["spacingMm"] == pytest.approx([0.5, 0.75, 2.0], abs=1e-6)

    # Analytical 0.5 isosurface bounds in LPS:
    # x in [2.5, 12.5] -> 100 - 0.5*x in [93.75, 98.75]
    # y in [1.5, 9.5]  -> -50 + 0.75*y in [-48.875, -42.875]
    # z in [3.5, 9.5]  -> 20 + 2.0*z in [27.0, 39.0]
    assert res["boundsLPS"]["minLPS"] == pytest.approx([93.75, -48.875, 27.0], abs=1e-5)
    assert res["boundsLPS"]["maxLPS"] == pytest.approx([98.75, -42.875, 39.0], abs=1e-5)

    # Verify files on disk & exact binary buffer lengths
    files = res["files"]
    assert (out_dir / files["vtpRelativePath"]).is_file()
    verts = np.frombuffer((out_dir / files["verticesRelativePath"]).read_bytes(), dtype="<f4").reshape((-1, 3))
    norms = np.frombuffer((out_dir / files["normalsRelativePath"]).read_bytes(), dtype="<f4").reshape((-1, 3))
    idxs = np.frombuffer((out_dir / files["indicesRelativePath"]).read_bytes(), dtype="<u4").reshape((-1, 3))
    assert verts.shape == (res["vertexCount"], 3)
    assert norms.shape == (res["vertexCount"], 3)
    assert idxs.shape == (res["triangleCount"], 3)
    assert np.all(idxs < res["vertexCount"])
    # Normals should be unit-length
    norm_lens = np.linalg.norm(norms, axis=1)
    assert np.allclose(norm_lens, 1.0, atol=1e-3)

    # Zero host path leaks in public JSON output
    assert not contains_local_filesystem_path(json.dumps(res))
    assert report_path.is_file()


def test_boundary_touching_and_rotated_grid_closes_cleanly(tmp_path: pathlib.Path) -> None:
    """Mask touching all 6 grid faces on a rotated affine closes cleanly via 1-voxel 0-padding."""
    nx, ny, nz = 6, 5, 4
    mask = np.ones((nz, ny, nx), dtype=np.uint8)  # touches every boundary face

    # 90-degree rotation around Z: col0 = (0, 0.5, 0), col1 = (-1.0, 0, 0), col2 = (0, 0, 1.5), origin = (10, 20, -30)
    v2w = [
        0.0, -1.0, 0.0, 10.0,
        0.5, 0.0, 0.0, 20.0,
        0.0, 0.0, 1.5, -30.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid([nx, ny, nz], v2w)
    mask_path = tmp_path / "boundary.u8.bin"
    mask_path.write_bytes(mask.tobytes())
    out_dir = tmp_path / "boundary_out"

    responses = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "surf-boundary",
                "type": "operation",
                "operation": "spatial.reconstructSurface",
                "payload": {
                    "schemaVersion": 1,
                    "maskPath": str(mask_path),
                    "grid": grid,
                    "segmentNumber": 2,
                    "segmentLabel": "BoundaryBlock",
                    "outDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )
    resp = responses[0]
    assert resp["ok"] is True
    res = resp["result"]
    assert res["cropGeometry"]["touchedGridBoundary"] is True
    assert res["cropGeometry"]["paddedOffsetXYZ"] == [-1, -1, -1]
    assert res["cropGeometry"]["paddedDimensionsXYZ"] == [8, 7, 6]
    assert res["degenerateTriangleCount"] == 0
    assert res["maskVoxelCount"] == 120
    assert res["maskVolumeMm3"] == pytest.approx(120 * 0.5 * 1.0 * 1.5, abs=1e-6)
    assert res["surfaceEnclosedVolumeMm3"] > 0.0

    # Voxel indices span [-0.5, 5.5] x [-0.5, 4.5] x [-0.5, 3.5]:
    # LPS X = 10 - 1.0 * y -> [5.5, 10.5]
    # LPS Y = 20 + 0.5 * x -> [19.75, 22.75]
    # LPS Z = -30 + 1.5 * z -> [-30.75, -24.75]
    assert res["boundsLPS"]["minLPS"] == pytest.approx([5.5, 19.75, -30.75], abs=1e-5)
    assert res["boundsLPS"]["maxLPS"] == pytest.approx([10.5, 22.75, -24.75], abs=1e-5)
    assert not contains_local_filesystem_path(json.dumps(resp))


def test_empty_mask_handled_gracefully(tmp_path: pathlib.Path) -> None:
    nx, ny, nz = 8, 8, 6
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    v2w = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid([nx, ny, nz], v2w)
    mask_path = tmp_path / "empty.u8.bin"
    mask_path.write_bytes(mask.tobytes())
    out_dir = tmp_path / "empty_out"

    responses = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "surf-empty",
                "type": "operation",
                "operation": "spatial.reconstructSurface",
                "payload": {
                    "schemaVersion": 1,
                    "maskPath": str(mask_path),
                    "grid": grid,
                    "segmentNumber": 3,
                    "segmentLabel": "EmptyLesion",
                    "outDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )
    resp = responses[0]
    assert resp["ok"] is True
    res = resp["result"]
    assert res["emptyMask"] is True
    assert res["maskVoxelCount"] == 0
    assert res["vertexCount"] == 0
    assert res["triangleCount"] == 0
    assert res["degenerateTriangleCount"] == 0
    assert res["boundsLPS"] is None
    assert res["cropGeometry"] is None
    assert res["surfaceEnclosedVolumeMm3"] == 0.0
    assert (out_dir / "surface.vtp").is_file()
    assert (out_dir / "surface-manifest.json").is_file()


def test_worker_sandbox_schema_version_and_mismatch_rejections(tmp_path: pathlib.Path) -> None:
    allowed_dir = tmp_path / "allowed"
    outside_dir = tmp_path / "outside"
    allowed_dir.mkdir()
    outside_dir.mkdir()

    outside_mask = outside_dir / "escape.u8.bin"
    outside_mask.write_bytes(np.zeros((4, 4, 4), dtype=np.uint8).tobytes())

    bad_len_mask = allowed_dir / "short.u8.bin"
    bad_len_mask.write_bytes(b"\x00\x01\x02")

    grid = _make_grid(
        [4, 4, 4],
        [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0],
    )

    responses = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "sandbox-escape",
                "type": "operation",
                "operation": "spatial.reconstructSurface",
                "payload": {
                    "schemaVersion": 1,
                    "maskPath": str(outside_mask),
                    "grid": grid,
                    "allowedRoot": str(tmp_path),  # tries to widen MS_WORKER_ALLOWED_ROOT
                },
            },
            {
                "schemaVersion": 1,
                "id": "bad-length",
                "type": "operation",
                "operation": "spatial.reconstructSurface",
                "payload": {
                    "schemaVersion": 1,
                    "maskPath": str(bad_len_mask),
                    "grid": grid,
                },
            },
            {
                "schemaVersion": 2,
                "id": "bad-schema",
                "type": "operation",
                "operation": "spatial.reconstructSurface",
                "payload": {"schemaVersion": 2},
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ],
        env_override={"MS_WORKER_ALLOWED_ROOT": str(allowed_dir)},
    )

    assert responses[0]["ok"] is False
    assert responses[0]["error"]["code"] == "PERMISSION_DENIED"
    assert not contains_local_filesystem_path(json.dumps(responses[0]))

    assert responses[1]["ok"] is False
    assert responses[1]["error"]["code"] == "SPATIAL_MISMATCH"

    assert responses[2]["ok"] is False
    assert responses[2]["error"]["code"] == "UNSUPPORTED_SCHEMA_VERSION"
