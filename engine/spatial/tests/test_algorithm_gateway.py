"""Tests for external algorithm gateway worker operations (MS-57 / ALG-01)."""

from __future__ import annotations

import base64
import hashlib
import pathlib
import subprocess
import sys

import numpy as np
import pytest

from medical_spatial_engine.algorithm_gateway import (
    AlgorithmGatewayError,
    run_algorithm_apply_mask_operation,
    run_algorithm_read_roi_operation,
)
from medical_spatial_engine.mask_codec import decode_full_mask, encode_mask_checkpoint
from medical_spatial_engine.protocol import handle_message


def _make_grid(dims_xyz: tuple[int, int, int] = (12, 10, 8), dtype: str = "int16") -> dict:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "dicom-for:ms57-test-frame",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": list(dims_xyz),
        "voxelToWorld": [
            0.5, 0.0, 0.0, -10.0,
            0.0, 0.75, 0.0, -20.0,
            0.0, 0.0, 2.0, 100.0,
            0.0, 0.0, 0.0, 1.0,
        ],
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _write_volume_and_mask(tmp_path: pathlib.Path) -> dict:
    grid = _make_grid((12, 10, 8), "int16")
    nx, ny, nz = 12, 10, 8

    # Deterministic synthetic CT volume
    vol = np.arange(nz * ny * nx, dtype=np.dtype("<i2")).reshape((nz, ny, nx)) - 500
    vol_path = tmp_path / "vol.raw"
    vol_path.write_bytes(vol.tobytes(order="C"))

    # Segment 1: 4x4x2 block inside [2..6, 2..6, 2..4]
    mask1 = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask1[2:4, 2:6, 2:6] = 1
    manifest1, ckpt1_bytes = encode_mask_checkpoint(
        mask1,
        reference_grid=grid,
        segment_number=1,
        segment_label="Liver",
    )
    ckpt1_path = tmp_path / "seg1.ckpt.zst"
    ckpt1_path.write_bytes(ckpt1_bytes)

    # Segment 2: 3x3x2 block inside [4..7, 4..7, 2..4] (partially overlaps seg1)
    mask2 = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask2[2:4, 4:7, 4:7] = 1
    manifest2, ckpt2_bytes = encode_mask_checkpoint(
        mask2,
        reference_grid=grid,
        segment_number=2,
        segment_label="Lesion",
    )
    ckpt2_path = tmp_path / "seg2.ckpt.zst"
    ckpt2_path.write_bytes(ckpt2_bytes)

    return {
        "grid": grid,
        "vol": vol,
        "vol_path": vol_path,
        "mask1": mask1,
        "manifest1": manifest1,
        "ckpt1_path": ckpt1_path,
        "mask2": mask2,
        "manifest2": manifest2,
        "ckpt2_path": ckpt2_path,
    }


def test_read_roi_returns_exact_subvolume_mask_offset_and_shifted_grid(tmp_path: pathlib.Path) -> None:
    fx = _write_volume_and_mask(tmp_path)
    roi = [2, 8, 2, 7, 2, 5]  # rx=6, ry=5, rz=3

    res = run_algorithm_read_roi_operation(
        {
            "grid": fx["grid"],
            "roiIjk": roi,
            "includeVolumeData": True,
            "volumeAssetPath": str(fx["vol_path"]),
            "volumeDtype": "int16",
            "segment": {
                "segmentId": "seg-1-liver",
                "segmentNumber": 1,
                "label": "Liver",
                "checkpointPayloadPath": str(fx["ckpt1_path"]),
                "checkpointManifest": fx["manifest1"],
            },
            "maskEncoding": "u8-base64",
            "allowedInputRoot": str(tmp_path),
        }
    )

    assert res["roiIjk"] == roi
    assert res["roiOffsetIjk"] == [2, 2, 2]
    assert res["roiDimensionsXYZ"] == [6, 5, 3]
    assert res["cropToSourceOffsetIjk"] == [2, 2, 2]
    # Shifted origin: (-10 + 0.5*2, -20 + 0.75*2, 100 + 2.0*2) = (-9.0, -18.5, 104.0)
    roi_mat = res["roiGrid"]["voxelToWorld"]
    assert roi_mat[3] == pytest.approx(-9.0)
    assert roi_mat[7] == pytest.approx(-18.5)
    assert roi_mat[11] == pytest.approx(104.0)
    assert res["roiGrid"]["dimensionsXYZ"] == [6, 5, 3]

    # Exact subvolume parity
    expected_subvol = np.ascontiguousarray(fx["vol"][2:5, 2:7, 2:8]).tobytes(order="C")
    decoded_vol = base64.b64decode(res["volumeRoi"]["dataBase64"])
    assert decoded_vol == expected_subvol
    assert res["volumeRoi"]["sha256"] == hashlib.sha256(expected_subvol).hexdigest()

    # Exact mask parity
    expected_mask = np.ascontiguousarray(fx["mask1"][2:5, 2:7, 2:8]).tobytes(order="C")
    decoded_mask = base64.b64decode(res["maskRoi"]["dataBase64"])
    assert decoded_mask == expected_mask
    assert res["maskRoi"]["sha256"] == hashlib.sha256(expected_mask).hexdigest()
    assert res["maskRoi"]["nonEmptyVoxelCount"] == int(np.count_nonzero(fx["mask1"][2:5, 2:7, 2:8]))

    # Lazy native import invariant verified in a clean Python process (unaffected by pytest collection of other test files)
    probe = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys, medical_spatial_engine.algorithm_gateway; "
            "assert 'vtk' not in sys.modules and 'SimpleITK' not in sys.modules",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert probe.returncode == 0, probe.stderr


def test_read_roi_enforces_memory_budget_before_allocation(tmp_path: pathlib.Path) -> None:
    fx = _write_volume_and_mask(tmp_path)
    with pytest.raises(AlgorithmGatewayError) as exc_info:
        run_algorithm_read_roi_operation(
            {
                "grid": fx["grid"],
                "roiIjk": [0, 12, 0, 10, 0, 8],
                "includeVolumeData": True,
                "volumeAssetPath": str(fx["vol_path"]),
                "volumeDtype": "int16",
                "segment": None,
                "maskEncoding": "u8-base64",
                "allowedInputRoot": str(tmp_path),
                "limits": {"maxMemoryBytes": 2048, "reservedInteractiveBytes": 1024},
            }
        )
    assert exc_info.value.code == "LIMIT_EXCEEDED"
    assert exc_info.value.details["reason"] == "RESOURCE_BUDGET_EXCEEDED"


def test_apply_mask_draft_updates_only_roi_and_recomputes_overlaps(tmp_path: pathlib.Path) -> None:
    fx = _write_volume_and_mask(tmp_path)
    upload_dir = tmp_path / "uploads"
    out_dir = tmp_path / "out"
    upload_dir.mkdir()
    out_dir.mkdir()

    # Local ROI [2..8, 2..7, 2..4] -> dims [6, 5, 2], offset [2, 2, 2]
    local_mask = fx["mask1"][2:4, 2:7, 2:8].copy()
    # Add 2 voxels at local (4,0,0) and (5,0,0) -> global (6,2,2), (7,2,2)
    # Remove 1 voxel at local (0,0,0) -> global (2,2,2)
    local_mask[0, 0, 4] = 1
    local_mask[0, 0, 5] = 1
    local_mask[0, 0, 0] = 0

    raw_bytes = local_mask.tobytes(order="C")
    upload_path = upload_dir / "refined.mask.u8"
    upload_path.write_bytes(raw_bytes)
    upload_sha = hashlib.sha256(raw_bytes).hexdigest()

    cat = {"codeValue": "123037004", "codingSchemeDesignator": "SCT", "codeMeaning": "Anatomical Structure"}
    ptype = {"codeValue": "10200004", "codingSchemeDesignator": "SCT", "codeMeaning": "Liver"}

    res = run_algorithm_apply_mask_operation(
        {
            "resultType": "local-mask-draft",
            "targetGrid": fx["grid"],
            "stagedUploadFilePath": str(upload_path),
            "uploadFileName": "refined.mask.u8",
            "expectedUploadSha256": upload_sha,
            "expectedUploadByteLength": len(raw_bytes),
            "maskFormat": "raw-u8",
            "maskDtype": "uint8",
            "dimensionsXYZ": [6, 5, 2],
            "offsetIjk": [2, 2, 2],
            "authorizedRoiIjk": [2, 8, 2, 7, 2, 4],
            "targetSegmentId": "seg-1-liver",
            "targetSegmentNumber": 1,
            "targetSegmentLabel": "Liver",
            "segmentedPropertyCategory": cat,
            "segmentedPropertyType": ptype,
            "existingTargetSegment": {
                "segmentId": "seg-1-liver",
                "segmentNumber": 1,
                "label": "Liver",
                "checkpointPayloadPath": str(fx["ckpt1_path"]),
                "checkpointManifest": fx["manifest1"],
            },
            "otherDraftSegments": [
                {
                    "segmentId": "seg-2-lesion",
                    "segmentNumber": 2,
                    "label": "Lesion",
                    "voxelCount": int(np.count_nonzero(fx["mask2"])),
                    "bboxIjk": fx["manifest2"]["bboxXYZ"],
                    "checkpointPayloadPath": str(fx["ckpt2_path"]),
                    "checkpointManifest": fx["manifest2"],
                }
            ],
            "preservedOverlapSummary": [],
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedUploadRoot": str(upload_dir),
            "allowedOutputRoot": str(out_dir),
        }
    )

    delta = res["delta"]
    assert delta["addedVoxelCount"] == 2
    assert delta["removedVoxelCount"] == 1
    assert delta["changedVoxelCount"] == 3
    assert delta["netDeltaVoxels"] == 1
    assert delta["beforeVoxelCount"] == 32
    assert delta["afterVoxelCount"] == 33
    assert delta["outOfRoiChangedVoxelCount"] == 0
    assert delta["actualChangedBboxIjk"] == [2, 8, 2, 3, 2, 3]
    assert delta["changedSlices"] == [2]

    # Verify overlap with seg-2-lesion is accurately recomputed (still 8 voxels in [4..6, 4..6, 2..4])
    assert len(res["overlapSummary"]) == 1
    assert res["overlapSummary"][0]["overlapVoxelCount"] == 8

    # Decode staged checkpoint and verify bit-exact match
    staged = res["stagedSegment"]
    ckpt_file = out_dir / staged["stagedCheckpointFileName"]
    assert ckpt_file.exists()
    full_decoded = decode_full_mask(staged["checkpointManifest"], ckpt_file.read_bytes())
    expected_full = fx["mask1"].copy()
    expected_full[2:4, 2:7, 2:8] = local_mask
    assert np.array_equal(full_decoded, expected_full)


def test_apply_mask_rejects_out_of_roi_changes_atomically(tmp_path: pathlib.Path) -> None:
    fx = _write_volume_and_mask(tmp_path)
    upload_dir = tmp_path / "uploads"
    out_dir = tmp_path / "out"
    upload_dir.mkdir()
    out_dir.mkdir()

    # Upload covers [1..9, 1..8, 2..4], while authorizedRoiIjk is [2..8, 2..7, 2..4]
    local_mask = fx["mask1"][2:4, 1:8, 1:9].copy()
    # Legal edit inside ROI + illegal edit at global (1, 1, 2) outside authorizedRoiIjk!
    local_mask[0, 1, 5] = 1
    local_mask[0, 0, 0] = 1  # global (1, 1, 2) -> OUT OF ROI!

    raw_bytes = local_mask.tobytes(order="C")
    upload_path = upload_dir / "illegal.mask.u8"
    upload_path.write_bytes(raw_bytes)
    upload_sha = hashlib.sha256(raw_bytes).hexdigest()

    with pytest.raises(AlgorithmGatewayError) as exc_info:
        run_algorithm_apply_mask_operation(
            {
                "resultType": "local-mask-draft",
                "targetGrid": fx["grid"],
                "stagedUploadFilePath": str(upload_path),
                "uploadFileName": "illegal.mask.u8",
                "expectedUploadSha256": upload_sha,
                "expectedUploadByteLength": len(raw_bytes),
                "maskFormat": "raw-u8",
                "maskDtype": "uint8",
                "dimensionsXYZ": [8, 7, 2],
                "offsetIjk": [1, 1, 2],
                "authorizedRoiIjk": [2, 8, 2, 7, 2, 4],
                "targetSegmentId": "seg-1-liver",
                "targetSegmentNumber": 1,
                "targetSegmentLabel": "Liver",
                "existingTargetSegment": {
                    "segmentId": "seg-1-liver",
                    "segmentNumber": 1,
                    "label": "Liver",
                    "checkpointPayloadPath": str(fx["ckpt1_path"]),
                    "checkpointManifest": fx["manifest1"],
                },
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedUploadRoot": str(upload_dir),
                "allowedOutputRoot": str(out_dir),
            }
        )

    assert exc_info.value.code == "PERMISSION_DENIED"
    assert exc_info.value.details["reason"] == "OUT_OF_ROI_BOUNDS"
    assert exc_info.value.details["outOfRoiChangedVoxelCount"] == 1
    assert [1, 1, 2] in exc_info.value.details["outOfRoiSampleVoxelsIjk"]
    # Zero staged files left in out_dir
    assert list(out_dir.iterdir()) == []


@pytest.mark.parametrize(
    "file_name,content,expected_code,expected_reason",
    [
        ("plugin.py", b"print('pwn')\x00\x00\x00", "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("malicious.bin", b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 8, "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("win.bin", b"MZ\x90\x00\x03\x00\x00\x00PE\x00\x00\x00\x00\x00\x00", "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("mod.bin", b"\x00asm\x01\x00\x00\x00" + b"\x00" * 8, "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("script.bin", b"#!/usr/bin/env p", "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("script_sh.bin", b"#!/bin/sh\necho 1", "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("script_sp.bin", b"#! /bin/bash\n#12", "UNSUPPORTED_FORMAT", "EXECUTABLE_PLUGIN_FORBIDDEN"),
        ("nonbin.mask.u8", bytes([0, 1, 2, 0] * 4), "INVALID_ARGUMENT", "NON_BINARY_MASK_VALUES"),
    ],
)
def test_apply_mask_rejects_executables_and_non_binary_values(
    tmp_path: pathlib.Path,
    file_name: str,
    content: bytes,
    expected_code: str,
    expected_reason: str,
) -> None:
    fx = _write_volume_and_mask(tmp_path)
    upload_dir = tmp_path / "uploads"
    out_dir = tmp_path / "out"
    upload_dir.mkdir()
    out_dir.mkdir()

    upload_path = upload_dir / file_name
    upload_path.write_bytes(content)

    with pytest.raises(AlgorithmGatewayError) as exc_info:
        run_algorithm_apply_mask_operation(
            {
                "resultType": "derived-segmentation",
                "targetGrid": fx["grid"],
                "stagedUploadFilePath": str(upload_path),
                "uploadFileName": file_name,
                "expectedUploadSha256": hashlib.sha256(content).hexdigest(),
                "expectedUploadByteLength": len(content),
                "maskFormat": "raw-u8",
                "maskDtype": "uint8",
                "dimensionsXYZ": [4, 2, 2],
                "offsetIjk": [0, 0, 0],
                "authorizedRoiIjk": None,
                "targetSegmentId": "seg-ext",
                "targetSegmentNumber": 1,
                "targetSegmentLabel": "External",
                "existingTargetSegment": None,
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedUploadRoot": str(upload_dir),
                "allowedOutputRoot": str(out_dir),
            }
        )

    assert exc_info.value.code == expected_code
    assert exc_info.value.details["reason"] == expected_reason
    assert list(out_dir.iterdir()) == []


def test_apply_mask_rejects_wrong_dtype_and_budget_and_cancellation(tmp_path: pathlib.Path) -> None:
    fx = _write_volume_and_mask(tmp_path)
    upload_dir = tmp_path / "uploads"
    out_dir = tmp_path / "out"
    upload_dir.mkdir()
    out_dir.mkdir()

    raw = bytes([0, 1] * 8)
    upload_path = upload_dir / "valid.mask.u8"
    upload_path.write_bytes(raw)
    sha = hashlib.sha256(raw).hexdigest()

    base_req = {
        "resultType": "derived-segmentation",
        "targetGrid": fx["grid"],
        "stagedUploadFilePath": str(upload_path),
        "uploadFileName": "valid.mask.u8",
        "expectedUploadSha256": sha,
        "expectedUploadByteLength": len(raw),
        "maskFormat": "raw-u8",
        "maskDtype": "float32",
        "dimensionsXYZ": [4, 2, 2],
        "offsetIjk": [0, 0, 0],
        "authorizedRoiIjk": None,
        "targetSegmentId": "seg-ext",
        "targetSegmentNumber": 1,
        "targetSegmentLabel": "External",
        "existingTargetSegment": None,
        "outputDir": str(out_dir),
        "allowedInputRoot": str(tmp_path),
        "allowedUploadRoot": str(upload_dir),
        "allowedOutputRoot": str(out_dir),
    }

    # Wrong dtype
    with pytest.raises(AlgorithmGatewayError) as dtype_err:
        run_algorithm_apply_mask_operation(base_req)
    assert dtype_err.value.code == "INVALID_ARGUMENT"
    assert dtype_err.value.details["reason"] == "UNSUPPORTED_MASK_DTYPE"

    # Pre-allocation memory budget
    with pytest.raises(AlgorithmGatewayError) as mem_err:
        run_algorithm_apply_mask_operation(
            {
                **base_req,
                "maskDtype": "uint8",
                "limits": {"maxMemoryBytes": 2048, "reservedInteractiveBytes": 1024},
            }
        )
    assert mem_err.value.code == "LIMIT_EXCEEDED"
    assert mem_err.value.details["reason"] == "RESOURCE_BUDGET_EXCEEDED"

    # Cancellation sentinel via protocol dispatcher
    cancel_file = out_dir / ".ms-cancel"
    cancel_file.write_text("cancel", encoding="utf-8")
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "alg-cancel-1",
            "type": "operation",
            "operation": "algorithm.applyMask",
            "payload": {**base_req, "maskDtype": "uint8"},
        }
    )
    assert should_exit is False
    assert resp["ok"] is False
    assert resp["error"]["code"] == "CANCELLED"


@pytest.mark.parametrize(
    "packed_bytes,expected_voxels",
    [
        # Starts with 0x23 0x21 ('#!') followed by NUL binary bytes (valid packed-lsb!)
        (bytes([0x23, 0x21, 0x00, 0x00]), bin(0x23).count("1") + bin(0x21).count("1")),
        # Starts with 0x4D 0x5A ('MZ') followed by 0x00 0x01 (valid packed-lsb, not PE!)
        (bytes([0x4D, 0x5A, 0x00, 0x01]), bin(0x4D).count("1") + bin(0x5A).count("1") + 1),
    ],
)
def test_apply_mask_accepts_valid_packed_lsb_starting_with_2321_or_4d5a(
    tmp_path: pathlib.Path,
    packed_bytes: bytes,
    expected_voxels: int,
) -> None:
    fx = _write_volume_and_mask(tmp_path)
    upload_dir = tmp_path / "uploads"
    out_dir = tmp_path / "out"
    upload_dir.mkdir()
    out_dir.mkdir()

    upload_path = upload_dir / "packed-edge.mask.bin"
    upload_path.write_bytes(packed_bytes)

    # dimsXYZ=[8, 2, 2] -> rowStride=1 byte, total = 2 * 2 * 1 = 4 bytes
    res = run_algorithm_apply_mask_operation(
        {
            "resultType": "derived-segmentation",
            "targetGrid": fx["grid"],
            "stagedUploadFilePath": str(upload_path),
            "uploadFileName": "packed-edge.mask.bin",
            "expectedUploadSha256": hashlib.sha256(packed_bytes).hexdigest(),
            "expectedUploadByteLength": len(packed_bytes),
            "maskFormat": "packed-lsb",
            "maskDtype": "uint8",
            "dimensionsXYZ": [8, 2, 2],
            "offsetIjk": [0, 0, 0],
            "authorizedRoiIjk": [0, 8, 0, 2, 0, 2],
            "targetSegmentId": "seg-packed-edge",
            "targetSegmentNumber": 1,
            "targetSegmentLabel": "PackedEdge",
            "existingTargetSegment": None,
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedUploadRoot": str(upload_dir),
            "allowedOutputRoot": str(out_dir),
        }
    )
    assert res["delta"]["afterVoxelCount"] == expected_voxels
    assert res["delta"]["outOfRoiChangedVoxelCount"] == 0


def test_apply_mask_set_multi_segment_overlaps_and_legal_empty_predictions(
    tmp_path: pathlib.Path,
) -> None:
    fx = _write_volume_and_mask(tmp_path)
    upload_dir = tmp_path / "uploads"
    out_dir = tmp_path / "out"
    upload_dir.mkdir()
    out_dir.mkdir()

    # Grid dimsXYZ=[8, 6, 4] -> 192 voxels total
    nx, ny, nz = fx["grid"]["dimensionsXYZ"]
    total = nx * ny * nz
    mask_a = bytearray(total)
    mask_b = bytearray(total)
    for i in range(0, 12):
        mask_a[i] = 1
    for i in range(6, 18):
        mask_b[i] = 1

    path_a = upload_dir / "seg_a.u8.bin"
    path_b = upload_dir / "seg_b.u8.bin"
    path_a.write_bytes(bytes(mask_a))
    path_b.write_bytes(bytes(mask_b))

    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "alg-mask-set-1",
            "type": "operation",
            "operation": "algorithm.applyMaskSet",
            "payload": {
                "resultType": "derived-segmentation-set",
                "targetGrid": fx["grid"],
                "authorizedRoiIjk": None,
                "segments": [
                    {
                        "targetSegmentId": "pred-liver",
                        "targetSegmentNumber": 1,
                        "targetSegmentLabel": "AI Liver",
                        "empty": False,
                        "stagedUploadFilePath": str(path_a),
                        "uploadFileName": "seg_a.u8.bin",
                        "expectedUploadSha256": hashlib.sha256(mask_a).hexdigest(),
                        "expectedUploadByteLength": len(mask_a),
                        "maskFormat": "raw-u8",
                        "maskDtype": "uint8",
                        "dimensionsXYZ": [nx, ny, nz],
                        "offsetIjk": [0, 0, 0],
                    },
                    {
                        "targetSegmentId": "pred-vessels",
                        "targetSegmentNumber": 2,
                        "targetSegmentLabel": "AI Vessels",
                        "empty": False,
                        "stagedUploadFilePath": str(path_b),
                        "uploadFileName": "seg_b.u8.bin",
                        "expectedUploadSha256": hashlib.sha256(mask_b).hexdigest(),
                        "expectedUploadByteLength": len(mask_b),
                        "maskFormat": "raw-u8",
                        "maskDtype": "uint8",
                        "dimensionsXYZ": [nx, ny, nz],
                        "offsetIjk": [0, 0, 0],
                    },
                    {
                        "targetSegmentId": "pred-tumor",
                        "targetSegmentNumber": 3,
                        "targetSegmentLabel": "AI Tumor",
                        "empty": True,
                    },
                ],
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedUploadRoot": str(upload_dir),
                "allowedOutputRoot": str(out_dir),
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is True
    res = resp["result"]
    assert res["predictionStatus"] == "partial-empty"
    assert len(res["stagedSegments"]) == 3
    assert res["stagedSegments"][2]["voxelCount"] == 0
    assert res["stagedSegments"][2]["stagedCheckpointFileName"] is None
    assert len(res["overlapSummary"]) == 1
    assert res["overlapSummary"][0]["overlapVoxelCount"] == 6
    assert res["overlapSummary"][0]["relation"] == "partial_overlap"

    # All-empty prediction (legal case0007 0-lesion result)
    out_empty = tmp_path / "out-empty"
    out_empty.mkdir()
    resp_empty, _ = handle_message(
        {
            "schemaVersion": 1,
            "id": "alg-mask-set-empty",
            "type": "operation",
            "operation": "algorithm.applyMaskSet",
            "payload": {
                "resultType": "derived-segmentation-set",
                "targetGrid": fx["grid"],
                "authorizedRoiIjk": None,
                "segments": [
                    {
                        "targetSegmentId": "pred-lesion",
                        "targetSegmentNumber": 1,
                        "targetSegmentLabel": "AI Lesion",
                        "empty": True,
                    }
                ],
                "outputDir": str(out_empty),
                "allowedInputRoot": str(tmp_path),
                "allowedUploadRoot": str(upload_dir),
                "allowedOutputRoot": str(out_empty),
            },
        }
    )
    assert resp_empty["ok"] is True
    assert resp_empty["result"]["predictionStatus"] == "empty"
    assert resp_empty["result"]["overlapSummary"] == []
    assert list(out_empty.iterdir()) == []


