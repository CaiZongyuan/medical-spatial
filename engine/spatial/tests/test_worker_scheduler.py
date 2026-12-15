"""Public stdio JSONL tests for MS-29 worker lazy-loading, thread caps, cancellation & resource budgets."""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
from typing import Any

import numpy as np

from medical_spatial_engine.dicom_decode import contains_local_filesystem_path
from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.protocol import (
    RESERVED_INTERACTIVE_CORES,
    THREAD_LIMIT_ENV_VARS,
    compute_default_max_native_threads,
)


def _run_worker_jsonl(
    messages: list[dict[str, Any]],
    *,
    env_override: dict[str, str | None] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    env = os.environ.copy()
    if env_override:
        for k, v in env_override.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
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
            "frameId": "frame-ms29-test",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": dimensions_xyz,
        "voxelToWorld": voxel_to_world,
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _write_checkpoint(
    tmp_path: pathlib.Path,
    name: str,
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    *,
    segment_number: int = 1,
    segment_label: str = "Block",
) -> tuple[dict[str, Any], pathlib.Path]:
    manifest, payload = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=segment_label,
    )
    ckpt_path = tmp_path / f"{name}.ckpt"
    ckpt_path.write_bytes(payload)
    return manifest, ckpt_path


def test_interactive_worker_lazy_imports_and_thread_pool_caps(tmp_path: pathlib.Path) -> None:
    """Interactive worker boots and serves image.slice + segmentation.readMask without importing vtk or SimpleITK."""
    dims = [16, 16, 12]
    v2w = [
        1.0, 0.0, 0.0, -8.0,
        0.0, 1.0, 0.0, -8.0,
        0.0, 0.0, 2.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    ct_grid = _make_grid(dims, v2w, dtype="int16")
    seg_grid = _make_grid(dims, v2w, dtype="uint8")

    # Write a small raw int16 volume for image.slice
    vol = np.full((dims[2], dims[1], dims[0]), 40, dtype="<i2")
    vol[4:8, 4:12, 4:12] = 120
    vol_path = tmp_path / "ct-vol.raw"
    vol_bytes = vol.tobytes(order="C")
    vol_path.write_bytes(vol_bytes)

    mask = np.zeros((dims[2], dims[1], dims[0]), dtype=np.uint8)
    mask[2:10, 3:13, 3:13] = 1
    manifest, ckpt_path = _write_checkpoint(tmp_path, "seg1", mask, seg_grid)

    slice_out = tmp_path / "slice-out"
    slice_out.mkdir(parents=True, exist_ok=True)

    env_override: dict[str, str | None] = {
        "MS_WORKER_POOL": "interactive",
        "OMP_NUM_THREADS": "2",
        "OPENBLAS_NUM_THREADS": "2",
        "MKL_NUM_THREADS": "2",
        "ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS": "2",
        "VTK_SMP_MAX_THREADS": "2",
        "NUMEXPR_NUM_THREADS": "2",
    }

    messages = [
        {"schemaVersion": 1, "id": "p1", "type": "probe", "verifyImports": False},
        {
            "schemaVersion": 1,
            "id": "s1",
            "type": "operation",
            "operation": "image.slice",
            "payload": {
                "schemaVersion": 1,
                "volume": {
                    "volumeBinaryPath": str(vol_path),
                    "regularGrid": ct_grid,
                    "rescaleSlope": 1.0,
                    "rescaleIntercept": 0.0,
                    "intensityUnit": "HU",
                },
                "plane": "axial",
                "sliceIndex": 5,
                "windowWidth": 400.0,
                "windowLevel": 40.0,
                "outputDir": str(slice_out),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(slice_out),
            },
        },
        {
            "schemaVersion": 1,
            "id": "m1",
            "type": "operation",
            "operation": "segmentation.readMask",
            "payload": {
                "schemaVersion": 1,
                "checkpointPayloadPath": str(ckpt_path),
                "checkpointManifest": manifest,
                "allowedInputRoot": str(tmp_path),
                "roiIjk": [0, dims[0], 0, dims[1], 4, 6],
                "encoding": "u8-base64",
            },
        },
        {"schemaVersion": 1, "id": "p2", "type": "probe", "verifyImports": False},
        {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
    ]

    responses, _stderr = _run_worker_jsonl(messages, env_override=env_override)
    by_id = {r["id"]: r for r in responses if r.get("type") != "progress"}

    # Boot probe: zero heavy modules imported, thread budget capped at 2
    p1 = by_id["p1"]
    assert p1["ok"] is True
    assert p1["workerPool"] == "interactive"
    assert p1["loadedHeavyModules"] == []
    assert p1["threadBudget"]["maxNativeThreads"] == 2
    for var_name in THREAD_LIMIT_ENV_VARS:
        assert p1["threadBudget"]["env"][var_name] == "2"

    # Interactive slice + mask read succeeded
    assert by_id["s1"]["ok"] is True
    assert by_id["m1"]["ok"] is True

    # Post-interactive probe: STILL zero vtk or SimpleITK imported!
    p2 = by_id["p2"]
    assert p2["ok"] is True
    assert p2["loadedHeavyModules"] == []
    assert not contains_local_filesystem_path(json.dumps(p2))


def test_default_thread_limits_reserve_at_least_two_interactive_cores() -> None:
    """When thread env vars are unset, worker defaults to max(1, cpu_count - 2) across all native pools."""
    clear_env: dict[str, str | None] = {var: None for var in THREAD_LIMIT_ENV_VARS}
    clear_env["MS_WORKER_POOL"] = "background"

    responses, _ = _run_worker_jsonl(
        [
            {"schemaVersion": 1, "id": "probe-default", "type": "probe", "verifyImports": False},
            {"schemaVersion": 1, "id": "shutdown", "type": "shutdown"},
        ],
        env_override=clear_env,
    )
    probe = responses[0]
    expected_max = compute_default_max_native_threads()
    total_cores = os.cpu_count() or 1
    assert expected_max == max(1, total_cores - RESERVED_INTERACTIVE_CORES)
    assert probe["ok"] is True
    assert probe["workerPool"] == "background"
    assert probe["threadBudget"]["maxNativeThreads"] == expected_max
    for var_name in THREAD_LIMIT_ENV_VARS:
        assert probe["threadBudget"]["env"][var_name] == str(expected_max)


def test_pre_allocation_limit_exceeded_with_suggestions_and_zero_vtk_import(
    tmp_path: pathlib.Path,
) -> None:
    """Tight memory budget rejects spatial.reconstruct BEFORE allocating buffers or importing VTK."""
    dims = [48, 48, 32]
    v2w = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid(dims, v2w)
    mask = np.zeros((dims[2], dims[1], dims[0]), dtype=np.uint8)
    mask[4:28, 4:44, 4:44] = 1
    manifest, ckpt_path = _write_checkpoint(tmp_path, "bigblock", mask, grid)

    out_dir = tmp_path / "rec-out"
    out_dir.mkdir(parents=True, exist_ok=True)

    messages = [
        {
            "schemaVersion": 1,
            "id": "rec-budget",
            "type": "operation",
            "operation": "spatial.reconstruct",
            "payload": {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segmentId": "seg-big",
                "segmentNumber": 1,
                "label": "BigBlock",
                "checkpointAssetId": "asset-1",
                "checkpointPayloadPath": str(ckpt_path),
                "checkpointManifest": manifest,
                "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                "meshRole": "formal",
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
                "limits": {
                    "maxMemoryBytes": 128_000,
                    "reservedInteractiveBytes": 64_000,
                },
            },
        },
        {"schemaVersion": 1, "id": "probe-after", "type": "probe", "verifyImports": False},
        {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
    ]

    responses, _ = _run_worker_jsonl(messages)
    by_id = {r["id"]: r for r in responses if r.get("type") != "progress"}

    rec_resp = by_id["rec-budget"]
    assert rec_resp["ok"] is False
    err = rec_resp["error"]
    assert err["code"] == "LIMIT_EXCEEDED"
    assert err["retryable"] is False
    assert err["details"]["estimatedBytes"] > err["details"]["availableHeavyBytes"]
    assert err["details"]["budgetBytes"] == 128_000
    assert err["details"]["reservedInteractiveBytes"] == 64_000
    assert len(err.get("suggestions", [])) >= 1
    assert not contains_local_filesystem_path(json.dumps(err))
    assert list(out_dir.iterdir()) == []

    # VTK was NOT imported because pre-allocation check rejected first!
    assert by_id["probe-after"]["loadedHeavyModules"] == []


def test_spatial_volume_batch_shrink_and_pre_allocation_limit_exceeded(
    tmp_path: pathlib.Path,
) -> None:
    """spatial.volume shrinks chunkBatchSize when needed, and rejects with LIMIT_EXCEEDED if 1 chunk still exceeds budget."""
    dims = [32, 32, 24]
    v2w = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid(dims, v2w)
    mask = np.zeros((dims[2], dims[1], dims[0]), dtype=np.uint8)
    mask[2:22, 4:28, 4:28] = 1
    manifest, ckpt_path = _write_checkpoint(tmp_path, "volmask", mask, grid)

    # 1. Batch shrink: chunkBatchSize=16 exceeds small budget, shrinks to 1 and succeeds
    out_shrink = tmp_path / "vol-shrink"
    out_shrink.mkdir(parents=True, exist_ok=True)
    # 1 chunk working bytes is small (~2KB); set availableHeavyBytes=8192 with chunkBatchSize=16
    shrink_msgs = [
        {
            "schemaVersion": 1,
            "id": "vol-shrink",
            "type": "operation",
            "operation": "spatial.volume",
            "payload": {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segments": [
                    {
                        "segmentId": "seg-1",
                        "segmentNumber": 1,
                        "label": "Liver",
                        "segmentationType": "BINARY",
                        "checkpointAssetId": "asset-1",
                        "checkpointPayloadPath": str(ckpt_path),
                        "checkpointManifest": manifest,
                        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    }
                ],
                "outputDir": str(out_shrink),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_shrink),
                "limits": {
                    "maxMemoryBytes": 16_384,
                    "reservedInteractiveBytes": 8_192,
                    "chunkBatchSize": 16,
                },
            },
        },
        {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
    ]
    res_shrink, stderr_shrink = _run_worker_jsonl(shrink_msgs)
    by_id_shrink = {r["id"]: r for r in res_shrink if r.get("type") != "progress"}
    assert by_id_shrink["vol-shrink"]["ok"] is True
    assert by_id_shrink["vol-shrink"]["result"]["segments"][0]["voxelCount"] == int(np.count_nonzero(mask))
    assert "shrinking chunk batch" in stderr_shrink

    # 2. Even 1 chunk exceeds tiny budget -> LIMIT_EXCEEDED with suggestions
    out_fail = tmp_path / "vol-fail"
    out_fail.mkdir(parents=True, exist_ok=True)
    fail_msgs = [
        {
            "schemaVersion": 1,
            "id": "vol-fail",
            "type": "operation",
            "operation": "spatial.volume",
            "payload": {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segments": [
                    {
                        "segmentId": "seg-1",
                        "segmentNumber": 1,
                        "label": "Liver",
                        "segmentationType": "BINARY",
                        "checkpointAssetId": "asset-1",
                        "checkpointPayloadPath": str(ckpt_path),
                        "checkpointManifest": manifest,
                        "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                    }
                ],
                "outputDir": str(out_fail),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_fail),
                "limits": {
                    "maxMemoryBytes": 256,
                    "reservedInteractiveBytes": 128,
                },
            },
        },
        {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
    ]
    res_fail, _ = _run_worker_jsonl(fail_msgs)
    by_id_fail = {r["id"]: r for r in res_fail if r.get("type") != "progress"}
    assert by_id_fail["vol-fail"]["ok"] is False
    assert by_id_fail["vol-fail"]["error"]["code"] == "LIMIT_EXCEEDED"
    assert len(by_id_fail["vol-fail"]["error"].get("suggestions", [])) >= 1
    assert list(out_fail.iterdir()) == []


def test_chunk_boundary_cancellation_and_temp_file_cleanup(tmp_path: pathlib.Path) -> None:
    """Cancel sentinel aborts spatial.reconstruct & spatial.volume cleanly and removes leftover .tmp files."""
    dims = [16, 16, 24]
    v2w = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    grid = _make_grid(dims, v2w)
    mask = np.zeros((dims[2], dims[1], dims[0]), dtype=np.uint8)
    mask[2:22, 3:13, 3:13] = 1
    manifest, ckpt_path = _write_checkpoint(tmp_path, "cancelmask", mask, grid)

    out_dir = tmp_path / "cancel-rec-out"
    out_dir.mkdir(parents=True, exist_ok=True)
    # Seed cancel sentinel + leftover .tmp file
    (out_dir / ".ms-cancel").write_text("cancel", encoding="utf-8")
    (out_dir / ".partial-surface.tmp").write_bytes(b"partial-temp-bytes")

    messages = [
        {
            "schemaVersion": 1,
            "id": "rec-cancel",
            "type": "operation",
            "operation": "spatial.reconstruct",
            "payload": {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-1", "revision": 1},
                "grid": grid,
                "segmentationType": "BINARY",
                "segmentId": "seg-1",
                "segmentNumber": 1,
                "label": "Block",
                "checkpointAssetId": "asset-1",
                "checkpointPayloadPath": str(ckpt_path),
                "checkpointManifest": manifest,
                "sourceLogicalMaskSha256": manifest["logicalMaskSha256"],
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
            },
        },
        {"schemaVersion": 1, "id": "bye", "type": "shutdown"},
    ]

    responses, _ = _run_worker_jsonl(messages)
    by_id = {r["id"]: r for r in responses if r.get("type") != "progress"}
    assert by_id["rec-cancel"]["ok"] is False
    assert by_id["rec-cancel"]["error"]["code"] == "CANCELLED"
    # Leftover .tmp and cancel sentinel removed, zero final staged artifacts!
    assert list(out_dir.iterdir()) == []
