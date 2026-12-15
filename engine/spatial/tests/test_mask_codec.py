"""Offline CI tests for D05 binary mask checkpoint codec and storage_benchmark CLI.

Zero TCIA / network dependency so CI passes cleanly and fast on Linux & Windows.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import zlib
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.dicom_decode import (
    compute_canonical_logical_mask_sha256,
    contains_local_filesystem_path,
)
from medical_spatial_engine.mask_codec import (
    MaskCheckpointReader,
    MaskCodecError,
    compute_empty_logical_mask_sha256,
    decode_full_mask,
    encode_mask_checkpoint,
    load_mask_checkpoint_files,
    read_global_slice,
    write_mask_checkpoint_files,
)
from medical_spatial_engine.storage_benchmark import main as storage_benchmark_main


def _make_grid(nx: int, ny: int, nz: int) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "test-mask-codec-frame",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [
            0.75, 0.0, 0.0, -50.0,
            0.0, 0.75, 0.0, -60.0,
            0.0, 0.0, 1.5, -100.0,
            0.0, 0.0, 0.0, 1.0,
        ],
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": "int16",
    }


def test_empty_mask_metadata_only_and_canonical_digest() -> None:
    nx, ny, nz = 19, 13, 11
    grid = _make_grid(nx, ny, nz)
    empty_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    expected_sha = compute_canonical_logical_mask_sha256(empty_mask)
    assert compute_empty_logical_mask_sha256(nx, ny, nz) == expected_sha

    for codec in ("zstd", "zlib"):
        for depth in (1, 8, 16, 0):
            manifest, payload = encode_mask_checkpoint(
                empty_mask,
                reference_grid=grid,
                segment_number=3,
                segment_label="Empty_Segment",
                codec=codec,
                compression_level=1,
                chunk_depth_z=depth,
            )
            assert manifest["schemaVersion"] == 1
            assert manifest["encodingVersion"] == 1
            assert manifest["empty"] is True
            assert manifest["bboxXYZ"] is None
            assert manifest["localDimsXYZ"] == [0, 0, 0]
            assert manifest["rowStrideBytes"] == 0
            assert manifest["voxelCount"] == 0
            assert manifest["payloadByteLength"] == 0
            assert manifest["indexByteLength"] == 0
            assert manifest["chunks"] == []
            assert manifest["logicalMaskSha256"] == expected_sha
            assert payload == b""

            for gz in range(nz):
                sl = read_global_slice(manifest, payload, gz)
                assert sl.shape == (ny, nx)
                assert sl.dtype == np.uint8
                assert not np.any(sl)

            full = decode_full_mask(manifest, payload)
            assert np.array_equal(full, empty_mask)


@pytest.mark.parametrize(
    ("case_name", "dims_xyz", "bbox"),
    [
        ("width_1_z_1_single_voxel", (9, 9, 9), (7, 8, 4, 5, 6, 7)),
        ("width_7_z_9_tail_1", (15, 11, 13), (3, 10, 2, 9, 2, 11)),
        ("width_13_z_11_tail_3", (25, 19, 17), (5, 18, 3, 14, 4, 15)),
        ("width_23_z_17_tail_1_and_9", (31, 23, 21), (4, 27, 2, 20, 1, 18)),
    ],
)
def test_non_multiple_of_8_widths_bbox_offset_and_tail_chunks(
    case_name: str,
    dims_xyz: tuple[int, int, int],
    bbox: tuple[int, int, int, int, int, int],
) -> None:
    nx, ny, nz = dims_xyz
    x0, x1, y0, y1, z0, z1 = bbox
    lx, ly, lz = x1 - x0, y1 - y0, z1 - z0
    grid = _make_grid(nx, ny, nz)

    rng = np.random.default_rng(20261215 + lx * 31 + lz)
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[z0:z1, y0:y1, x0:x1] = rng.integers(0, 2, size=(lz, ly, lx), dtype=np.uint8)
    # Guarantee exact tight bbox corners are occupied
    mask[z0, y0, x0] = 1
    mask[z1 - 1, y1 - 1, x1 - 1] = 1

    expected_sha = compute_canonical_logical_mask_sha256(mask)
    expected_stride = (lx + 7) // 8

    seen_digests: set[str] = set()
    for codec in ("zstd", "zlib"):
        for depth in (1, 8, 16, 0):
            manifest, payload = encode_mask_checkpoint(
                mask,
                reference_grid=grid,
                segment_number=1,
                segment_label=case_name,
                codec=codec,
                compression_level=1,
                chunk_depth_z=depth,
            )
            assert manifest["empty"] is False
            assert manifest["bboxXYZ"] == [x0, x1, y0, y1, z0, z1]
            assert manifest["localDimsXYZ"] == [lx, ly, lz]
            assert manifest["rowStrideBytes"] == expected_stride
            assert manifest["voxelCount"] == int(np.count_nonzero(mask))
            assert manifest["logicalMaskSha256"] == expected_sha
            seen_digests.add(manifest["logicalMaskSha256"])

            # Verify tail chunk preserves exact remaining depth
            if depth == 0:
                assert len(manifest["chunks"]) == 1
                assert manifest["chunks"][0]["localZEnd"] - manifest["chunks"][0]["localZStart"] == lz
            else:
                expected_tail = lz % depth if (lz % depth != 0) else min(depth, lz)
                last_chunk = manifest["chunks"][-1]
                assert (last_chunk["localZEnd"] - last_chunk["localZStart"]) == expected_tail

            reader = MaskCheckpointReader(manifest, payload)
            # Every global slice (including out-of-bbox zero-filled slices)
            for gz in range(nz):
                plane = reader.read_global_slice(gz)
                assert np.array_equal(plane, mask[gz]), f"{case_name} {codec} d={depth} z={gz}"

            full = reader.decode_full_mask()
            assert int(np.count_nonzero(full ^ mask)) == 0

    assert len(seen_digests) == 1


def test_slice_edges_overlapping_objects_and_high_noise_roundtrip(tmp_path: pathlib.Path) -> None:
    nx, ny, nz = 37, 29, 17
    grid = _make_grid(nx, ny, nz)

    # 1. Slice-edge pixels touching all 8 corners and outer faces
    edges = np.zeros((nz, ny, nx), dtype=np.uint8)
    for cz in (0, nz - 1):
        for cy in (0, ny - 1):
            for cx in (0, nx - 1):
                edges[cz, cy, cx] = 1
    edges[0, 0, :] = 1
    edges[nz - 1, ny - 1, :] = 1
    edges[:, 0, nx - 1] = 1

    m_edge, p_edge = encode_mask_checkpoint(edges, reference_grid=grid, segment_number=1, segment_label="Edges")
    assert m_edge["bboxXYZ"] == [0, nx, 0, ny, 0, nz]
    assert int(np.count_nonzero(decode_full_mask(m_edge, p_edge) ^ edges)) == 0

    # Disk persistence roundtrip
    m_path, p_path = write_mask_checkpoint_files(tmp_path, m_edge, p_edge, prefix="edges")
    m_loaded, p_loaded = load_mask_checkpoint_files(m_path, p_path)
    assert int(np.count_nonzero(decode_full_mask(m_loaded, p_loaded) ^ edges)) == 0

    # 2. Overlapping objects preserve exact intersection & difference
    obj_a = np.zeros((nz, ny, nx), dtype=np.uint8)
    obj_b = np.zeros((nz, ny, nx), dtype=np.uint8)
    obj_a[2:14, 4:21, 5:26] = 1
    obj_b[6:16, 10:25, 12:33] = 1
    expected_overlap = int(np.count_nonzero(obj_a & obj_b))
    assert expected_overlap > 0

    ma, pa = encode_mask_checkpoint(obj_a, reference_grid=grid, segment_number=1, segment_label="Liver")
    mb, pb = encode_mask_checkpoint(obj_b, reference_grid=grid, segment_number=2, segment_label="Tumor")
    dec_a = decode_full_mask(ma, pa)
    dec_b = decode_full_mask(mb, pb)
    assert int(np.count_nonzero(dec_a ^ obj_a)) == 0
    assert int(np.count_nonzero(dec_b ^ obj_b)) == 0
    assert int(np.count_nonzero(dec_a & dec_b)) == expected_overlap

    # 3. High-noise 50% Bernoulli speckled mask across layouts
    rng = np.random.default_rng(20261215)
    noisy = rng.integers(0, 2, size=(nz, ny, nx), dtype=np.uint8)
    ref_sha = compute_canonical_logical_mask_sha256(noisy)
    for depth in (1, 8, 16, 0):
        mn, pn = encode_mask_checkpoint(
            noisy,
            reference_grid=grid,
            segment_number=3,
            segment_label="HighNoise",
            chunk_depth_z=depth,
        )
        assert mn["logicalMaskSha256"] == ref_sha
        assert int(np.count_nonzero(decode_full_mask(mn, pn) ^ noisy)) == 0


def test_corruption_truncation_missing_chunk_and_unsupported_versions_fail_explicitly() -> None:
    nx, ny, nz = 25, 19, 17
    grid = _make_grid(nx, ny, nz)
    rng = np.random.default_rng(42)
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[3:14, 2:15, 5:18] = rng.integers(0, 2, size=(11, 13, 13), dtype=np.uint8)
    mask[3, 2, 5] = 1
    mask[13, 14, 17] = 1

    manifest, payload = encode_mask_checkpoint(
        mask,
        reference_grid=grid,
        segment_number=1,
        segment_label="IntegrityTarget",
        codec="zstd",
        compression_level=1,
        chunk_depth_z=8,
    )

    # 1. 1-bit flip in compressed bytes -> CORRUPT_ASSET
    flipped = bytearray(payload)
    flipped[len(flipped) // 2] ^= 0x01
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(manifest, bytes(flipped))
    assert exc_info.value.code == "CORRUPT_ASSET"
    assert not contains_local_filesystem_path(exc_info.value.message)

    # 2. Truncated payload -> CORRUPT_ASSET
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(manifest, payload[:-8])
    assert exc_info.value.code == "CORRUPT_ASSET"

    # 3. Missing chunk entry -> CORRUPT_ASSET
    missing_chunk = copy.deepcopy(manifest)
    missing_chunk["chunks"] = missing_chunk["chunks"][:-1]
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(missing_chunk, payload)
    assert exc_info.value.code == "CORRUPT_ASSET"

    # 4. Tampered logicalMaskSha256 -> CORRUPT_ASSET
    bad_logical = copy.deepcopy(manifest)
    bad_logical["logicalMaskSha256"] = "0" * 64
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(bad_logical, payload)
    assert exc_info.value.code == "CORRUPT_ASSET"

    # 5. Out-of-range slice index -> INVALID_ARGUMENT
    for bad_z in (-1, nz, True):
        with pytest.raises(MaskCodecError) as exc_info:
            read_global_slice(manifest, payload, bad_z)  # type: ignore[arg-type]
        assert exc_info.value.code == "INVALID_ARGUMENT"

    # 6. Unknown encodingVersion: 2 -> UNSUPPORTED_FORMAT
    bad_enc = copy.deepcopy(manifest)
    bad_enc["encodingVersion"] = 2
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(bad_enc, payload)
    assert exc_info.value.code == "UNSUPPORTED_FORMAT"

    # 7. Breaking schemaVersion: 2 -> UNSUPPORTED_SCHEMA_VERSION
    bad_schema = copy.deepcopy(manifest)
    bad_schema["schemaVersion"] = 2
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(bad_schema, payload)
    assert exc_info.value.code == "UNSUPPORTED_SCHEMA_VERSION"

    # 8. Unknown codec -> UNSUPPORTED_FORMAT
    bad_codec = copy.deepcopy(manifest)
    bad_codec["codec"] = "lz4"
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(bad_codec, payload)
    assert exc_info.value.code == "UNSUPPORTED_FORMAT"

    # 9. Non-binary mask values (> 1) rejected on encode
    non_binary = np.zeros((nz, ny, nx), dtype=np.uint8)
    non_binary[5, 5, 5] = 2
    with pytest.raises(MaskCodecError) as exc_info:
        encode_mask_checkpoint(non_binary, reference_grid=grid)
    assert exc_info.value.code == "INVALID_ARGUMENT"


def test_chunk_index_empty_invariants_and_zlib_decompression_cap_regressions() -> None:
    nx, ny, nz = 25, 19, 17
    grid = _make_grid(nx, ny, nz)
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[3:14, 2:15, 5:18] = 1

    manifest, payload = encode_mask_checkpoint(
        mask,
        reference_grid=grid,
        segment_number=1,
        segment_label="ChunkIndexTarget",
        codec="zstd",
        compression_level=1,
        chunk_depth_z=8,
    )

    # 1. Missing chunkIndex raises MaskCodecError("CORRUPT_ASSET"), never KeyError
    missing_chunk_idx = copy.deepcopy(manifest)
    del missing_chunk_idx["chunks"][0]["chunkIndex"]
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(missing_chunk_idx, payload)
    assert exc_info.value.code == "CORRUPT_ASSET"
    assert exc_info.value.details == {"reason": "MALFORMED_CHUNK_ENTRY", "chunkIndex": 0}

    # 2. Non-sequential chunkIndex raises MaskCodecError("CORRUPT_ASSET")
    non_seq_chunk_idx = copy.deepcopy(manifest)
    non_seq_chunk_idx["chunks"][1]["chunkIndex"] = 5
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(non_seq_chunk_idx, payload)
    assert exc_info.value.code == "CORRUPT_ASSET"
    assert exc_info.value.details == {"reason": "MALFORMED_CHUNK_ENTRY", "chunkIndex": 1}

    # 3. Empty manifest with inconsistent localDimsXYZ / rowStrideBytes / voxelCount -> CORRUPT_ASSET
    empty_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    empty_manifest, empty_payload = encode_mask_checkpoint(
        empty_mask,
        reference_grid=grid,
        segment_number=2,
        segment_label="EmptyTarget",
    )
    for field, bad_val in (
        ("localDimsXYZ", [1, 0, 0]),
        ("rowStrideBytes", 1),
        ("voxelCount", 5),
    ):
        bad_empty = copy.deepcopy(empty_manifest)
        bad_empty[field] = bad_val
        with pytest.raises(MaskCodecError) as exc_info:
            decode_full_mask(bad_empty, empty_payload)
        assert exc_info.value.code == "CORRUPT_ASSET"
        assert exc_info.value.details == {"reason": "INCONSISTENT_EMPTY_MANIFEST"}

    # 4. Zlib oversized decompressed payload (zip-bomb cap) -> CORRUPT_ASSET
    zlib_manifest, _zlib_payload = encode_mask_checkpoint(
        mask,
        reference_grid=grid,
        segment_number=1,
        segment_label="ZlibCapTarget",
        codec="zlib",
        compression_level=1,
        chunk_depth_z=0,
    )
    expected_uncomp = zlib_manifest["chunks"][0]["uncompressedByteLength"]
    bomb_raw = b"\x00" * (expected_uncomp * 8)
    bomb_comp = zlib.compress(bomb_raw, 1)
    tampered_zlib_manifest = copy.deepcopy(zlib_manifest)
    tampered_zlib_manifest["payloadByteLength"] = len(bomb_comp)
    tampered_zlib_manifest["chunks"][0]["compressedByteLength"] = len(bomb_comp)
    tampered_zlib_manifest["chunks"][0]["compressedSha256"] = hashlib.sha256(bomb_comp).hexdigest()
    with pytest.raises(MaskCodecError) as exc_info:
        decode_full_mask(tampered_zlib_manifest, bomb_comp)
    assert exc_info.value.code == "CORRUPT_ASSET"
    assert exc_info.value.details is not None
    assert exc_info.value.details["reason"] == "UNCOMPRESSED_LENGTH_MISMATCH"


def test_storage_benchmark_cli_offline_synthetic_and_sandbox(
    tmp_path: pathlib.Path,
) -> None:
    report_path = tmp_path / "synthetic-report.json"
    trace_path = tmp_path / "synthetic-trace.json"

    rc = storage_benchmark_main(
        [
            "--mode",
            "synthetic",
            "--runs",
            "2",
            "--seed",
            "20261215",
            "--ct-reads",
            "16",
            "--mask-reads",
            "16",
            "--trace-out",
            str(trace_path),
            "--report",
            str(report_path),
            "--allowed-root",
            str(tmp_path),
        ]
    )
    assert rc == 0
    assert report_path.exists()
    assert trace_path.exists()

    report_text = report_path.read_text(encoding="utf-8")
    assert not contains_local_filesystem_path(report_text)
    report = json.loads(report_text)
    assert report["schemaVersion"] == 1
    assert report["status"] == "ok"
    assert report["mode"] == "synthetic"
    assert report["runCount"] == 2
    assert report["seed"] == 20261215
    assert report["ct"]["coldRead"]["verifiedSha256Match"] is True
    assert report["ct"]["warmMemmapRead"]["verifiedSha256Match"] is True
    assert len(report["ct"]["planeSliceCopy"]) == 3
    for plane in report["ct"]["planeSliceCopy"]:
        assert plane["checksumVerifiedCountPerRun"] == 16

    assert len(report["maskLayouts"]) == 8
    defaults = [lay for lay in report["maskLayouts"] if lay["isDefault"]]
    assert len(defaults) == 1
    assert defaults[0]["layoutId"] == "zstd-l1-d8"
    for lay in report["maskLayouts"]:
        assert lay["allBitExactXorZero"] is True
        assert lay["allLogicalSha256Match"] is True

    assert len(report["edgeCases"]) >= 8
    assert all(case["passed"] for case in report["edgeCases"])
    assert len(report["corruptionCases"]) >= 7
    assert all(case["passed"] for case in report["corruptionCases"])

    # Replay the exact saved trace and confirm identical traceSha256
    replay_report_path = tmp_path / "replay-report.json"
    rc_replay = storage_benchmark_main(
        [
            "--mode",
            "synthetic",
            "--runs",
            "1",
            "--seed",
            "20261215",
            "--trace-in",
            str(trace_path),
            "--report",
            str(replay_report_path),
            "--allowed-root",
            str(tmp_path),
        ]
    )
    assert rc_replay == 0
    replay_report = json.loads(replay_report_path.read_text(encoding="utf-8"))
    assert replay_report["traceSummary"]["traceSha256"] == report["traceSummary"]["traceSha256"]

    # Enforce MS_WORKER_ALLOWED_ROOT sandbox rejection on CLI --report outside sandbox
    sandbox_dir = tmp_path / "sandbox_only"
    sandbox_dir.mkdir()
    outside_report = tmp_path / "outside.json"
    env = os.environ.copy()
    env["MS_WORKER_ALLOWED_ROOT"] = str(sandbox_dir)
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "medical_spatial_engine.storage_benchmark",
            "--mode",
            "synthetic",
            "--runs",
            "1",
            "--report",
            str(outside_report),
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert proc.returncode == 1
    err = json.loads(proc.stdout)
    assert err["ok"] is False
    assert err["error"]["code"] == "PERMISSION_DENIED"
    assert not contains_local_filesystem_path(proc.stdout)
    assert not outside_report.exists()
