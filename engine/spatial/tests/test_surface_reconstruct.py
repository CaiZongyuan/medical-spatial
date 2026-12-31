"""Public worker stdio JSONL tests for MS-28 spatial.reconstruct (VTK Flying Edges 3D)."""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import struct
import subprocess
import sys
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.dicom_decode import (
    contains_local_filesystem_path,
    decode_ct_and_binary_seg,
)
from medical_spatial_engine.mask_codec import encode_mask_checkpoint


def _run_worker_jsonl(
    messages: list[dict[str, Any]],
    *,
    env_override: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], str]:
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
    lines = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    return lines, proc.stderr


def _make_grid(
    dimensions_xyz: list[int],
    voxel_to_world: list[float],
    dtype: str = "uint8",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "frame-ms28-test",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": dimensions_xyz,
        "voxelToWorld": voxel_to_world,
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _unpack_msbg(raw: bytes) -> tuple[int, np.ndarray, np.ndarray, np.ndarray]:
    assert len(raw) >= 24
    assert raw[:4] == b"MSBG"
    version, v_count, t_count, flags, reserved = struct.unpack("<5I", raw[4:24])
    assert version == 1
    assert flags == 3
    assert reserved == 0
    expected_len = 24 + v_count * 12 + v_count * 12 + t_count * 12
    assert len(raw) == expected_len
    off = 24
    verts = np.frombuffer(raw, dtype="<f4", count=v_count * 3, offset=off).reshape((-1, 3))
    off += v_count * 12
    norms = np.frombuffer(raw, dtype="<f4", count=v_count * 3, offset=off).reshape((-1, 3))
    off += v_count * 12
    tris = np.frombuffer(raw, dtype="<u4", count=t_count * 3, offset=off).reshape((-1, 3))
    return version, verts, norms, tris


def _signed_mesh_volume(verts: np.ndarray, tris: np.ndarray) -> float:
    if tris.shape[0] == 0:
        return 0.0
    v0 = verts[tris[:, 0]].astype(np.float64)
    v1 = verts[tris[:, 1]].astype(np.float64)
    v2 = verts[tris[:, 2]].astype(np.float64)
    return float(np.sum(np.einsum("ij,ij->i", v0, np.cross(v1, v2))) / 6.0)


def _count_boundary_edges(tris: np.ndarray) -> int:
    """Count undirected edges shared by only 1 triangle (0 means watertight closed surface)."""
    edge_counts: dict[tuple[int, int], int] = {}
    for a, b, c in tris.tolist():
        for u, v in ((a, b), (b, c), (c, a)):
            key = (u, v) if u < v else (v, u)
            edge_counts[key] = edge_counts.get(key, 0) + 1
    return sum(1 for cnt in edge_counts.values() if cnt != 2)


def _write_checkpoint(
    tmp_path: pathlib.Path,
    name: str,
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    *,
    segment_number: int = 1,
    segment_label: str = "Block",
) -> tuple[dict[str, Any], pathlib.Path | None]:
    manifest, payload = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=segment_label,
    )
    if manifest["empty"]:
        return manifest, None
    ckpt_path = tmp_path / f"{name}.ckpt.bin"
    ckpt_path.write_bytes(payload)
    return manifest, ckpt_path


def _find_local_crlm() -> tuple[pathlib.Path, pathlib.Path] | None:
    repo_root = pathlib.Path(__file__).resolve().parents[3]
    for candidate in (
        repo_root / ".scratch" / "data" / "tcia-crlm",
        repo_root.parent.parent / ".scratch" / "data" / "tcia-crlm",
    ):
        ct_dir = candidate / "ct"
        seg_dir = candidate / "seg"
        if ct_dir.is_dir() and seg_dir.is_dir():
            seg_files = sorted(seg_dir.glob("*.dcm"))
            if seg_files:
                return ct_dir, seg_files[0]
    return None


def test_reconstruct_nonzero_origin_orientation_flip_and_outward_winding(tmp_path: pathlib.Path) -> None:
    """Non-zero origin + anisotropic spacing + X-axis flip (det < 0) restores outward winding & exact LPS bounds."""
    nx, ny, nz = 16, 14, 12
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[4:10, 2:10, 3:13] = 1  # 10x8x6 = 480 voxels

    v2w = [
        -0.5, 0.0, 0.0, 100.0,
        0.0, 0.75, 0.0, -50.0,
        0.0, 0.0, 2.0, 20.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid([nx, ny, nz], v2w)
    manifest, ckpt_path = _write_checkpoint(tmp_path, "flipped", mask, grid, segment_number=5, segment_label="FlippedBlock")
    out_dir = tmp_path / "out_flipped"

    lines, stderr = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "rec-flip-1",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    "schemaVersion": 1,
                    "sourceSegmentation": {"id": "seg-flip", "revision": 1},
                    "grid": grid,
                    "segmentationType": "BINARY",
                    "segmentId": "seg-5-flipped",
                    "segmentNumber": 5,
                    "label": "FlippedBlock",
                    "maskRepresentation": "d05-binary-checkpoint",
                    "checkpointAssetId": "asset-ckpt-1",
                    "checkpointPayloadPath": str(ckpt_path),
                    "checkpointManifest": manifest,
                    "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    "meshRole": "formal",
                    "smoothingIterations": 0,
                    "smoothingPassBand": 0.1,
                    "decimationTargetReduction": 0.0,
                    "includeVtp": True,
                    "includeBrowserBinary": True,
                    "outputDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )

    progress_msgs = [m for m in lines if m.get("type") == "progress"]
    assert len(progress_msgs) >= 3
    assert progress_msgs[0]["progress"] == 0
    assert progress_msgs[-1]["progress"] == 100
    assert "spatial.reconstruct done" in stderr

    resp = next(m for m in lines if m.get("id") == "rec-flip-1" and "ok" in m)
    assert resp["ok"] is True
    assert not contains_local_filesystem_path(json.dumps(resp))

    res = resp["result"]
    assert res["algorithmId"] == "vtk.flying-edges-3d"
    assert res["isovalue"] == 0.5
    assert res["boundaryPadVoxels"] == 1
    assert res["meshRole"] == "formal"
    assert res["isEmpty"] is False
    assert res["sourceMaskVoxelCount"] == 480
    assert res["sourceMaskVolumeMm3"] == pytest.approx(360.0, abs=1e-6)
    assert res["degenerateTriangleCount"] == 0
    assert res["cropGeometry"]["affineDeterminantSign"] == -1
    assert res["cropGeometry"]["paddedOffsetXYZ"] == [2, 1, 3]
    assert res["cropGeometry"]["paddedDimensionsXYZ"] == [12, 10, 8]

    # Exact 0.5 isosurface LPS bounds: [minX, maxX, minY, maxY, minZ, maxZ]
    assert res["boundsLPS"] == pytest.approx(
        [93.75, 98.75, -48.875, -42.875, 27.0, 39.0],
        abs=1e-4,
    )

    # Verify packed MSBG v1 binary matches SHA-256, watertightness, and positive outward signed volume!
    bin_bytes = (out_dir / res["stagedBinaryFileName"]).read_bytes()
    assert hashlib.sha256(bin_bytes).hexdigest() == res["stagedBinarySha256"]
    assert len(bin_bytes) == res["stagedBinaryByteLength"]
    _ver, verts, norms, tris = _unpack_msbg(bin_bytes)
    assert verts.shape == (res["vertexCount"], 3)
    assert norms.shape == (res["vertexCount"], 3)
    assert tris.shape == (res["triangleCount"], 3)
    assert np.all(np.isfinite(verts))
    assert np.all(np.isfinite(norms))
    assert _count_boundary_edges(tris) == 0
    signed_vol = _signed_mesh_volume(verts, tris)
    assert signed_vol > 340.0  # Positive signed volume proves consistent outward winding despite det < 0!
    assert res["meshEnclosedVolumeMm3"] == pytest.approx(signed_vol, rel=1e-4)

    # Verify VTP staged file exists and matches digest
    vtp_bytes = (out_dir / res["stagedVtpFileName"]).read_bytes()
    assert hashlib.sha256(vtp_bytes).hexdigest() == res["stagedVtpSha256"]
    assert len(vtp_bytes) == res["stagedVtpByteLength"]


def test_reconstruct_boundary_touching_6_faces_and_oblique_rotation(tmp_path: pathlib.Path) -> None:
    """Mask touching all 6 faces on a 90-degree rotated grid closes into a watertight surface via 1-voxel pad."""
    nx, ny, nz = 6, 5, 4
    mask = np.ones((nz, ny, nx), dtype=np.uint8)  # touches all 6 faces
    v2w = [
        0.0, -1.0, 0.0, 10.0,
        0.5, 0.0, 0.0, 20.0,
        0.0, 0.0, 1.5, -30.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid([nx, ny, nz], v2w)
    manifest, ckpt_path = _write_checkpoint(tmp_path, "boundary", mask, grid, segment_number=2, segment_label="Boundary6")
    out_dir = tmp_path / "out_boundary"

    lines, _ = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "rec-boundary",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    "schemaVersion": 1,
                    "sourceSegmentation": {"id": "seg-b6", "revision": 1},
                    "grid": grid,
                    "segmentationType": "BINARY",
                    "segmentId": "seg-2-b6",
                    "segmentNumber": 2,
                    "label": "Boundary6",
                    "checkpointAssetId": "asset-b6",
                    "checkpointPayloadPath": str(ckpt_path),
                    "checkpointManifest": manifest,
                    "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    "meshRole": "formal",
                    "smoothingIterations": 0,
                    "smoothingPassBand": 0.1,
                    "decimationTargetReduction": 0.0,
                    "includeVtp": True,
                    "includeBrowserBinary": True,
                    "outputDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )

    resp = next(m for m in lines if m.get("id") == "rec-boundary" and "ok" in m)
    assert resp["ok"] is True
    res = resp["result"]
    assert res["cropGeometry"]["touchedGridBoundary"] is True
    assert res["cropGeometry"]["paddedOffsetXYZ"] == [-1, -1, -1]
    assert res["cropGeometry"]["paddedDimensionsXYZ"] == [8, 7, 6]
    assert res["degenerateTriangleCount"] == 0
    assert res["boundsLPS"] == pytest.approx(
        [5.5, 10.5, 19.75, 22.75, -30.75, -24.75],
        abs=1e-4,
    )

    _ver, verts, _norms, tris = _unpack_msbg((out_dir / res["stagedBinaryFileName"]).read_bytes())
    assert _count_boundary_edges(tris) == 0  # Watertight closed surface across all 6 faces!
    assert _signed_mesh_volume(verts, tris) > 0.0


def test_reconstruct_empty_object_returns_clean_empty_mesh(tmp_path: pathlib.Path) -> None:
    """Empty D05 segment produces clean 0-vertex/0-triangle mesh without crashing VTK."""
    grid = _make_grid(
        [8, 8, 6],
        [1.0, 0.0, 0.0, 5.0, 0.0, 1.0, 0.0, -5.0, 0.0, 0.0, 1.0, 10.0, 0.0, 0.0, 0.0, 1.0],
    )
    mask = np.zeros((6, 8, 8), dtype=np.uint8)
    manifest, ckpt_path = _write_checkpoint(tmp_path, "empty", mask, grid, segment_number=3, segment_label="EmptyObj")
    assert ckpt_path is None
    out_dir = tmp_path / "out_empty"

    lines, _ = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "rec-empty",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    "schemaVersion": 1,
                    "sourceSegmentation": {"id": "seg-empty", "revision": 1},
                    "grid": grid,
                    "segmentationType": "BINARY",
                    "segmentId": "seg-3-empty",
                    "segmentNumber": 3,
                    "label": "EmptyObj",
                    "checkpointAssetId": None,
                    "checkpointPayloadPath": None,
                    "checkpointManifest": manifest,
                    "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    "meshRole": "preview",
                    "smoothingIterations": 10,
                    "smoothingPassBand": 0.1,
                    "decimationTargetReduction": 0.5,
                    "includeVtp": True,
                    "includeBrowserBinary": True,
                    "outputDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )

    resp = next(m for m in lines if m.get("id") == "rec-empty" and "ok" in m)
    assert resp["ok"] is True
    res = resp["result"]
    assert res["isEmpty"] is True
    assert res["meshRole"] == "preview"
    assert res["vertexCount"] == 0
    assert res["triangleCount"] == 0
    assert res["degenerateTriangleCount"] == 0
    assert res["boundsLPS"] is None
    assert res["sourceMaskVoxelCount"] == 0
    assert res["sourceMaskVolumeMm3"] == 0.0
    assert res["meshEnclosedVolumeMm3"] == 0.0
    _ver, verts, norms, tris = _unpack_msbg((out_dir / res["stagedBinaryFileName"]).read_bytes())
    assert verts.shape == (0, 3)
    assert norms.shape == (0, 3)
    assert tris.shape == (0, 3)


def test_smoothing_and_decimation_preserve_source_mask_volume(tmp_path: pathlib.Path) -> None:
    """Smoothing + decimation reduce/smooth mesh geometry while NEVER altering sourceMaskVolumeMm3."""
    nx, ny, nz = 24, 24, 20
    zz, yy, xx = np.ogrid[:nz, :ny, :nx]
    sphere = (((xx - 12) ** 2 + (yy - 12) ** 2 + (zz - 10) ** 2) <= 7**2).astype(np.uint8)
    grid = _make_grid(
        [nx, ny, nz],
        [1.0, 0.0, 0.0, -20.0, 0.0, 1.0, 0.0, 15.0, 0.0, 0.0, 1.5, -10.0, 0.0, 0.0, 0.0, 1.0],
    )
    manifest, ckpt_path = _write_checkpoint(tmp_path, "sphere", sphere, grid, segment_number=1, segment_label="Sphere")

    out_raw = tmp_path / "out_raw"
    out_smooth = tmp_path / "out_smooth"
    out_preview = tmp_path / "out_preview"

    def _req(msg_id: str, out_dir: pathlib.Path, role: str, smooth: int, decimate: float) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "id": msg_id,
            "type": "operation",
            "operation": "spatial.reconstruct",
            "payload": {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-sph", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segmentId": "seg-1-sphere",
                "segmentNumber": 1,
                "label": "Sphere",
                "checkpointAssetId": "asset-sph",
                "checkpointPayloadPath": str(ckpt_path),
                "checkpointManifest": manifest,
                "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                "meshRole": role,
                "smoothingIterations": smooth,
                "smoothingPassBand": 0.1,
                "decimationTargetReduction": decimate,
                "includeVtp": True,
                "includeBrowserBinary": True,
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            },
        }

    lines, _ = _run_worker_jsonl(
        [
            _req("raw", out_raw, "formal", 0, 0.0),
            _req("smooth", out_smooth, "formal", 20, 0.0),
            _req("preview", out_preview, "preview", 15, 0.5),
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )
    by_id = {m["id"]: m["result"] for m in lines if "ok" in m and m["ok"] is True and m["id"] != "bye"}

    raw_r = by_id["raw"]
    smooth_r = by_id["smooth"]
    preview_r = by_id["preview"]

    expected_voxels = int(np.count_nonzero(sphere))
    expected_vol = expected_voxels * 1.5
    assert raw_r["sourceMaskVoxelCount"] == expected_voxels
    assert smooth_r["sourceMaskVoxelCount"] == expected_voxels
    assert preview_r["sourceMaskVoxelCount"] == expected_voxels
    assert raw_r["sourceMaskVolumeMm3"] == pytest.approx(expected_vol, abs=1e-6)
    assert smooth_r["sourceMaskVolumeMm3"] == pytest.approx(expected_vol, abs=1e-6)
    assert preview_r["sourceMaskVolumeMm3"] == pytest.approx(expected_vol, abs=1e-6)

    # Smoothing changes mesh surface digest while keeping source mask volume identical
    assert smooth_r["surfaceSha256"] != raw_r["surfaceSha256"]
    assert smooth_r["parameters"] == {
        "smoothingIterations": 20,
        "smoothingPassBand": 0.1,
        "decimationTargetReduction": 0.0,
    }
    # Decimation significantly lowers triangle count for preview
    assert preview_r["meshRole"] == "preview"
    assert preview_r["triangleCount"] < raw_r["triangleCount"] * 0.7
    assert preview_r["degenerateTriangleCount"] == 0
    assert smooth_r["degenerateTriangleCount"] == 0


def test_reconstruct_rejects_invalid_inputs_and_invalid_output_with_zero_staged_files(
    tmp_path: pathlib.Path,
) -> None:
    """Rejects non-regular/singular/fractional/corrupt inputs and invalid output without staging any file."""
    grid = _make_grid(
        [8, 8, 6],
        [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0],
    )
    mask = np.zeros((6, 8, 8), dtype=np.uint8)
    mask[1:5, 1:6, 1:6] = 1
    manifest, ckpt_path = _write_checkpoint(tmp_path, "valid", mask, grid)
    assert ckpt_path is not None

    corrupt_ckpt = tmp_path / "corrupt.ckpt.bin"
    raw_bytes = bytearray(ckpt_path.read_bytes())
    raw_bytes[0] ^= 0xFF
    corrupt_ckpt.write_bytes(bytes(raw_bytes))

    out_nonreg = tmp_path / "out_nonreg"
    out_frac = tmp_path / "out_frac"
    out_corrupt = tmp_path / "out_corrupt"
    out_invalid_mesh = tmp_path / "out_invalid_mesh"

    base_payload: dict[str, Any] = {
        "schemaVersion": 1,
        "sourceSegmentation": {"id": "seg-err", "revision": 1},
        "grid": grid,
        "segmentationType": "BINARY",
        "segmentId": "seg-1",
        "segmentNumber": 1,
        "label": "Test",
        "checkpointAssetId": "asset-1",
        "checkpointPayloadPath": str(ckpt_path),
        "checkpointManifest": manifest,
        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
        "meshRole": "formal",
        "smoothingIterations": 0,
        "smoothingPassBand": 0.1,
        "decimationTargetReduction": 0.0,
        "includeVtp": True,
        "includeBrowserBinary": True,
        "allowedRoot": str(tmp_path),
    }

    lines, _ = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "bad-nonreg",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    **base_payload,
                    "grid": {**grid, "gridKind": "irregular"},
                    "outputDir": str(out_nonreg),
                },
            },
            {
                "schemaVersion": 1,
                "id": "bad-frac",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    **base_payload,
                    "segmentationType": "FRACTIONAL",
                    "outputDir": str(out_frac),
                },
            },
            {
                "schemaVersion": 1,
                "id": "bad-corrupt",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    **base_payload,
                    "checkpointPayloadPath": str(corrupt_ckpt),
                    "outputDir": str(out_corrupt),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )
    errs = {m["id"]: m for m in lines if "ok" in m and m["id"] != "bye"}
    assert errs["bad-nonreg"]["ok"] is False
    assert errs["bad-nonreg"]["error"]["code"] == "SPATIAL_MISMATCH"
    assert errs["bad-frac"]["ok"] is False
    assert errs["bad-frac"]["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert errs["bad-corrupt"]["ok"] is False
    assert errs["bad-corrupt"]["error"]["code"] == "CORRUPT_ASSET"
    assert not out_nonreg.exists()
    assert not out_frac.exists()
    assert not out_corrupt.exists()
    assert not contains_local_filesystem_path(json.dumps(errs))

    # Inject output validation failure -> fails cleanly with ZERO staged files written!
    inv_lines, _ = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "bad-output",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {**base_payload, "outputDir": str(out_invalid_mesh)},
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ],
        env_override={"MS_SPATIAL_RECONSTRUCT_INJECT_INVALID_OUTPUT": "1"},
    )
    inv_resp = next(m for m in inv_lines if m.get("id") == "bad-output" and "ok" in m)
    assert inv_resp["ok"] is False
    assert inv_resp["error"]["code"] == "WORKER_FAILED"
    assert inv_resp["error"]["details"]["reason"] == "INVALID_OUTPUT_MESH"
    assert not out_invalid_mesh.exists()


def test_real_crlm_ct_1005_liver_and_tumor_1_exact_slicer_5_12_4_parity(tmp_path: pathlib.Path) -> None:
    """Real CRLM-CT-1005 Liver & Tumor_1 exact topology & <= 1e-5 mm bounds parity vs 3D Slicer 5.12.4."""
    crlm = _find_local_crlm()
    if crlm is None:
        pytest.skip("Local read-only TCIA CRLM-CT-1005 dataset not present.")

    ct_dir, seg_file = crlm
    decoded_dir = tmp_path / "decoded"
    decode_report = decode_ct_and_binary_seg(
        ct_dir=ct_dir,
        seg_file=seg_file,
        out_dir=decoded_dir,
    )
    grid = decode_report["ct"]["grid"]
    nx, ny, nz = [int(v) for v in grid["dimensionsXYZ"]]

    # Authoritative 3D Slicer 5.12.4 closed surface reference from docs/evidence/M0/MS-05.md
    slicer_ref = {
        1: {
            "label": "Liver",
            "vertices": 141_278,
            "triangles": 282_552,
            "voxels": 1_413_327,
            "bounds": [-157.768574, 25.073134, -135.965858, 53.819206, -383.25, -234.75],
            "maskVolMm3": 1_261_791.977701,
        },
        5: {
            "label": "Tumor_1",
            "vertices": 15_420,
            "triangles": 30_836,
            "voxels": 52_187,
            "bounds": [-126.909214, -78.305722, -119.764694, -54.960038, -317.25, -272.25],
            "maskVolMm3": 46_591.579967,
        },
    }

    requests: list[dict[str, Any]] = []
    for seg_num, ref in slicer_ref.items():
        raw_mask = np.frombuffer(
            (decoded_dir / "masks" / f"segment_{seg_num}.u8.bin").read_bytes(),
            dtype=np.uint8,
        ).reshape((nz, ny, nx))
        manifest, ckpt_path = _write_checkpoint(
            tmp_path,
            f"crlm_seg_{seg_num}",
            raw_mask,
            grid,
            segment_number=seg_num,
            segment_label=ref["label"],
        )
        requests.append(
            {
                "schemaVersion": 1,
                "id": f"crlm-{seg_num}",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    "schemaVersion": 1,
                    "sourceSegmentation": {"id": "seg-crlm-1005", "revision": 1},
                    "grid": grid,
                    "segmentationType": "BINARY",
                    "segmentId": f"seg-{seg_num}-{ref['label'].lower()}",
                    "segmentNumber": seg_num,
                    "label": ref["label"],
                    "checkpointAssetId": f"asset-ckpt-{seg_num}",
                    "checkpointPayloadPath": str(ckpt_path),
                    "checkpointManifest": manifest,
                    "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    "meshRole": "formal",
                    "smoothingIterations": 0,
                    "smoothingPassBand": 0.1,
                    "decimationTargetReduction": 0.0,
                    "includeVtp": True,
                    "includeBrowserBinary": True,
                    "outputDir": str(tmp_path / f"out_crlm_{seg_num}"),
                    "allowedRoot": str(tmp_path),
                },
            }
        )
        if seg_num == 5:
            # Also verify smoothed Tumor_1 keeps authoritative mask volume identical
            requests.append(
                {
                    "schemaVersion": 1,
                    "id": "crlm-5-smooth",
                    "type": "operation",
                    "operation": "spatial.reconstruct",
                    "payload": {
                        "schemaVersion": 1,
                        "sourceSegmentation": {"id": "seg-crlm-1005", "revision": 1},
                        "grid": grid,
                        "segmentationType": "BINARY",
                        "segmentId": "seg-5-tumor_1",
                        "segmentNumber": 5,
                        "label": "Tumor_1",
                        "checkpointAssetId": "asset-ckpt-5",
                        "checkpointPayloadPath": str(ckpt_path),
                        "checkpointManifest": manifest,
                        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                        "meshRole": "formal",
                        "smoothingIterations": 10,
                        "smoothingPassBand": 0.1,
                        "decimationTargetReduction": 0.0,
                        "includeVtp": False,
                        "includeBrowserBinary": True,
                        "outputDir": str(tmp_path / "out_crlm_5_smooth"),
                        "allowedRoot": str(tmp_path),
                    },
                }
            )

    requests.append({"schemaVersion": 1, "id": "bye", "type": "shutdown"})
    lines, _ = _run_worker_jsonl(requests)
    by_id = {m["id"]: m["result"] for m in lines if "ok" in m and m["ok"] is True and m["id"] != "bye"}

    for seg_num, ref in slicer_ref.items():
        res = by_id[f"crlm-{seg_num}"]
        assert res["vertexCount"] == ref["vertices"]
        assert res["triangleCount"] == ref["triangles"]
        assert res["degenerateTriangleCount"] == 0
        assert res["sourceMaskVoxelCount"] == ref["voxels"]
        assert res["sourceMaskVolumeMm3"] == pytest.approx(ref["maskVolMm3"], abs=1e-4)
        max_bounds_diff = max(abs(a - b) for a, b in zip(res["boundsLPS"], ref["bounds"], strict=True))
        assert max_bounds_diff <= 1e-5

    # Smoothed Tumor_1 MUST preserve exact sourceMaskVolumeMm3
    smooth_t1 = by_id["crlm-5-smooth"]
    assert smooth_t1["sourceMaskVoxelCount"] == 52_187
    assert smooth_t1["sourceMaskVolumeMm3"] == pytest.approx(46_591.579967, abs=1e-4)
    assert smooth_t1["stagedVtpFileName"] is None
    assert smooth_t1["stagedBinaryFileName"] == "surface.msbg"


def test_preview_stride_downsampling_preserves_volume_and_lps_bounds(tmp_path: pathlib.Path) -> None:
    """Large >8M-voxel preview masks stride-downsample cleanly while preserving exact volume & LPS bounds."""
    nx, ny, nz = 220, 220, 180  # 8,712,000 voxels (> 8M threshold)
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    # Place two spaced solid blocks spanning the full grid bbox so cropped volume exceeds 8M voxels
    mask[10:40, 10:40, 10:40] = 1
    mask[140:170, 180:210, 180:210] = 1
    grid = _make_grid(
        [nx, ny, nz],
        [0.75, 0.0, 0.0, -100.0, 0.0, 0.75, 0.0, -80.0, 0.0, 0.0, 1.0, -200.0, 0.0, 0.0, 0.0, 1.0],
    )
    manifest, ckpt_path = _write_checkpoint(tmp_path, "large_preview", mask, grid, segment_number=1, segment_label="LargePreview")

    out_dir = tmp_path / "out_large_preview"
    lines, _ = _run_worker_jsonl(
        [
            {
                "schemaVersion": 1,
                "id": "large-prev",
                "type": "operation",
                "operation": "spatial.reconstruct",
                "payload": {
                    "schemaVersion": 1,
                    "sourceSegmentation": {"id": "seg-large", "revision": 1},
                    "grid": grid,
                    "segmentationType": "BINARY",
                    "segmentId": "seg-1-large",
                    "segmentNumber": 1,
                    "label": "LargePreview",
                    "checkpointAssetId": "asset-large",
                    "checkpointPayloadPath": str(ckpt_path),
                    "checkpointManifest": manifest,
                    "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    "meshRole": "preview",
                    "smoothingIterations": 6,
                    "smoothingPassBand": 0.1,
                    "decimationTargetReduction": 0.5,
                    "includeVtp": False,
                    "includeBrowserBinary": True,
                    "outputDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
        ]
    )
    by_id = {m["id"]: m["result"] for m in lines if "ok" in m and m["ok"] is True and m["id"] != "bye"}
    res = by_id["large-prev"]
    expected_voxels = 2 * 30 * 30 * 30
    assert res["sourceMaskVoxelCount"] == expected_voxels
    assert res["sourceMaskVolumeMm3"] == pytest.approx(expected_voxels * 0.75 * 0.75 * 1.0, abs=1e-4)
    assert res["degenerateTriangleCount"] == 0
    assert res["triangleCount"] > 0
    assert res["stagedBinaryFileName"] == "surface.msbg"
    # Verify patient LPS bounds remain aligned within one coarse preview stride (~2 mm)
    assert abs(res["boundsLPS"][0] - (-100.0 + 10 * 0.75)) <= 2.5
    assert abs(res["boundsLPS"][1] - (-100.0 + 209 * 0.75)) <= 2.5
    assert abs(res["boundsLPS"][4] - (-200.0 + 10 * 1.0)) <= 2.5
    assert abs(res["boundsLPS"][5] - (-200.0 + 169 * 1.0)) <= 2.5
