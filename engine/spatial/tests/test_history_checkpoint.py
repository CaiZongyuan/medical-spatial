"""Comprehensive unit & protocol tests for MS-21 patch-chain replay, undo/redo, diff/restore, and checkpoint compaction."""

from __future__ import annotations

import hashlib
import pathlib
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.annotation import (
    AnnotationError,
    apply_stroke_operation,
    decode_xor_patch,
    encode_optimal_xor_patch,
)
from medical_spatial_engine.history_checkpoint import (
    apply_xor_patch_to_mask,
    decode_or_recover_segment_mask,
    replay_segment_patch_chain,
    run_history_apply_patch_operation,
    run_history_compact_checkpoint_operation,
    run_history_diff_operation,
)
from medical_spatial_engine.mask_codec import (
    MaskCheckpointReader,
    MaskCodecError,
    encode_mask_checkpoint,
)
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)


def _make_anisotropic_grid(nx: int = 32, ny: int = 28, nz: int = 12) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "dicom-for:1.2.826.0.1.3680043.21",
            "dicomFrameOfReferenceUID": "1.2.826.0.1.3680043.21",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [
            0.5, 0.0, 0.0, -50.0,
            0.0, 1.0, 0.0, -30.0,
            0.0, 0.0, 2.0, 10.0,
            0.0, 0.0, 0.0, 1.0,
        ],
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": "uint8",
    }


def _voxel_to_lps(grid: dict[str, Any], x: int, y: int, z: int) -> list[float]:
    m = grid["voxelToWorld"]
    return [
        m[0] * x + m[1] * y + m[2] * z + m[3],
        m[4] * x + m[5] * y + m[6] * z + m[7],
        m[8] * x + m[9] * y + m[10] * z + m[11],
    ]


def _make_segment_spec(
    tmp_path: pathlib.Path,
    grid: dict[str, Any],
    mask_zyx: np.ndarray,
    *,
    segment_id: str,
    segment_number: int,
    label: str,
    tag: str,
) -> dict[str, Any]:
    slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask_zyx)
    obj_digest = compute_object_digest_sha256(
        regular_grid=grid,
        segment_id=segment_id,
        segment_number=segment_number,
        label=label,
        category=None,
        prop_type=None,
        slice_digests=slice_digests,
    )
    manifest, payload_bytes = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=label,
        precomputed_logical_mask_sha256=logical_sha,
    )
    ckpt_path: str | None = None
    ckpt_asset_id: str | None = None
    if not manifest["empty"]:
        file_path = tmp_path / f"{tag}_{segment_id}.d05.bin"
        file_path.write_bytes(payload_bytes)
        ckpt_path = str(file_path)
        ckpt_asset_id = f"asset-{hashlib.sha256(payload_bytes).hexdigest()}"

    return {
        "segmentId": segment_id,
        "segmentNumber": segment_number,
        "label": label,
        "voxelCount": int(np.count_nonzero(mask_zyx)),
        "bboxIjk": manifest["bboxXYZ"],
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_sha,
        "objectDigestSha256": obj_digest,
        "checkpointAssetId": ckpt_asset_id,
        "checkpointIndex": manifest,
        "checkpointPayloadPath": ckpt_path,
        "referencedFrameCount": 0,
        "zeroFilledSliceCount": int(mask_zyx.shape[0] - np.count_nonzero(np.any(mask_zyx, axis=(1, 2)))),
        "sourceFrameCount": 0,
        "sourceSopReferences": [],
    }


def _apply_updated_segment_to_spec(
    prev_spec: dict[str, Any],
    updated: dict[str, Any],
    out_dir: pathlib.Path,
) -> dict[str, Any]:
    ckpt_name = updated["stagedCheckpointFileName"]
    ckpt_path = str(out_dir / ckpt_name) if ckpt_name else None
    ckpt_asset_id = f"asset-{updated['checkpointFileSha256']}" if updated["checkpointFileSha256"] else None
    return {
        **prev_spec,
        "voxelCount": int(updated["checkpointIndex"]["voxelCount"]),
        "bboxIjk": updated["bboxIjk"],
        "sliceDigestsSha256": updated["sliceDigestsSha256"],
        "logicalMaskSha256": updated["logicalMaskSha256"],
        "objectDigestSha256": updated["objectDigestSha256"],
        "checkpointAssetId": ckpt_asset_id,
        "checkpointIndex": updated["checkpointIndex"],
        "checkpointPayloadPath": ckpt_path,
    }


def test_xor_encoding_selects_smaller_between_rle_and_bitmap() -> None:
    # Sparse contiguous block -> rle-xor MUST win
    sparse = np.zeros((4, 32, 32), dtype=np.uint8)
    sparse[1, 10:15, 10:20] = 1
    enc_s, bytes_s, rle_len_s, bmp_len_s = encode_optimal_xor_patch(sparse)
    assert enc_s == "rle-xor"
    assert len(bytes_s) == rle_len_s <= bmp_len_s
    dec_enc_s, dec_s = decode_xor_patch(bytes_s, (32, 32, 4))
    assert dec_enc_s == "rle-xor"
    np.testing.assert_array_equal(dec_s, sparse)

    # Dense high-frequency checkerboard -> bitmap-xor MUST win
    zz, yy, xx = np.indices((2, 16, 16))
    checker = ((zz + yy + xx) % 2).astype(np.uint8)
    enc_d, bytes_d, rle_len_d, bmp_len_d = encode_optimal_xor_patch(checker)
    assert enc_d == "bitmap-xor"
    assert len(bytes_d) == bmp_len_d < rle_len_d
    dec_enc_d, dec_d = decode_xor_patch(bytes_d, (16, 16, 2))
    assert dec_enc_d == "bitmap-xor"
    np.testing.assert_array_equal(dec_d, checker)


def test_patch_reversibility_bbox_expansion_full_erase_empty_paint_and_overlap_edge(
    tmp_path: pathlib.Path,
) -> None:
    """Verify exact voxel-level forward + inverse XOR replay across all 4 geometric edge cases."""
    grid = _make_anisotropic_grid(32, 28, 12)
    nx, ny, nz = grid["dimensionsXYZ"]

    # Initial masks: Liver is non-empty; Tumor starts EMPTY (empty-object paint test!)
    liver_init = np.zeros((nz, ny, nx), dtype=np.uint8)
    liver_init[3:8, 8:20, 10:22] = 1
    tumor_init = np.zeros((nz, ny, nx), dtype=np.uint8)

    liver_spec = _make_segment_spec(
        tmp_path, grid, liver_init,
        segment_id="seg-1-liver", segment_number=1, label="Liver", tag="r1",
    )
    tumor_spec = _make_segment_spec(
        tmp_path, grid, tumor_init,
        segment_id="seg-2-tumor", segment_number=2, label="Tumor_1", tag="r1",
    )
    assert tumor_spec["bboxIjk"] is None

    overlaps: list[dict[str, Any]] = [
        {
            "segmentIds": ["seg-1-liver", "seg-2-tumor"],
            "segmentNumbers": [1, 2],
            "segmentLabels": ["Liver", "Tumor_1"],
            "overlapVoxelCount": 0,
            "overlapVolumeMm3": 0.0,
            "overlapVolumeMl": 0.0,
            "relation": "disjoint",
        }
    ]

    # Step 1: Empty-object paint on Tumor_1 overlapping Liver's edge (x=21, y=14, z=5)
    out1 = tmp_path / "step1"
    s1 = apply_stroke_operation(
        regular_grid=grid,
        target_segment=tumor_spec,
        other_segments=[liver_spec],
        existing_overlap_summary=overlaps,
        stroke={
            "commandId": "cmd-empty-paint",
            "operation": "paint",
            "plane": "axial",
            "sliceIndex": 5,
            "pointsLPS": [_voxel_to_lps(grid, 21, 14, 5)],
            "radiusMm": 2.0,
            "clientPatchSuperseded": False,
        },
        output_dir=out1,
        allowed_root=tmp_path,
    )
    assert s1["changed"] is True
    assert s1["voxelCountBefore"] == 0
    assert s1["voxelCountAfter"] > 0
    assert s1["updatedSegment"]["bboxIjk"] is not None
    # Liver overlap increased strictly at overlapping edge while Liver itself is untouched!
    assert s1["overlapSummary"][0]["overlapVoxelCount"] > 0

    tumor_r2 = _apply_updated_segment_to_spec(tumor_spec, s1["updatedSegment"], out1)
    p1_step = {
        "revision": 2,
        "segmentId": "seg-2-tumor",
        "bboxIjk": s1["patchBboxIjk"],
        "beforeDigestSha256": s1["beforeDigestSha256"],
        "afterDigestSha256": s1["afterDigestSha256"],
        "beforeObjectDigestSha256": s1["beforeObjectDigestSha256"],
        "afterObjectDigestSha256": s1["afterObjectDigestSha256"],
        "encoding": s1["encoding"],
        "patchByteLength": s1["patchByteLength"],
        "patchSha256": s1["patchFileSha256"],
        "patchPayloadPath": str(out1 / s1["stagedPatchFileName"]),
    }

    # Step 2: Bbox expansion — paint Tumor_1 far outside previous bbox (z=9, x=7, y=6)
    out2 = tmp_path / "step2"
    s2 = apply_stroke_operation(
        regular_grid=grid,
        target_segment=tumor_r2,
        other_segments=[liver_spec],
        existing_overlap_summary=s1["overlapSummary"],
        stroke={
            "commandId": "cmd-bbox-expand",
            "operation": "paint",
            "plane": "axial",
            "sliceIndex": 9,
            "pointsLPS": [_voxel_to_lps(grid, 7, 6, 9)],
            "radiusMm": 1.5,
            "clientPatchSuperseded": False,
        },
        output_dir=out2,
        allowed_root=tmp_path,
    )
    assert s2["changed"] is True
    old_bbox = tumor_r2["bboxIjk"]
    new_bbox = s2["updatedSegment"]["bboxIjk"]
    assert new_bbox[0] < old_bbox[0] and new_bbox[2] < old_bbox[2] and new_bbox[5] > old_bbox[5]

    tumor_r3 = _apply_updated_segment_to_spec(tumor_r2, s2["updatedSegment"], out2)
    p2_step = {
        "revision": 3,
        "segmentId": "seg-2-tumor",
        "bboxIjk": s2["patchBboxIjk"],
        "beforeDigestSha256": s2["beforeDigestSha256"],
        "afterDigestSha256": s2["afterDigestSha256"],
        "beforeObjectDigestSha256": s2["beforeObjectDigestSha256"],
        "afterObjectDigestSha256": s2["afterObjectDigestSha256"],
        "encoding": s2["encoding"],
        "patchByteLength": s2["patchByteLength"],
        "patchSha256": s2["patchFileSha256"],
        "patchPayloadPath": str(out2 / s2["stagedPatchFileName"]),
    }

    # Step 3 & 4: Full-object erase on both slices z=5 and z=9 -> returns to empty (bboxIjk: None)!
    out3 = tmp_path / "step3"
    s3 = apply_stroke_operation(
        regular_grid=grid,
        target_segment=tumor_r3,
        other_segments=[liver_spec],
        existing_overlap_summary=s2["overlapSummary"],
        stroke={
            "commandId": "cmd-erase-z5",
            "operation": "erase",
            "plane": "axial",
            "sliceIndex": 5,
            "pointsLPS": [_voxel_to_lps(grid, 21, 14, 5)],
            "radiusMm": 3.0,
            "clientPatchSuperseded": False,
        },
        output_dir=out3,
        allowed_root=tmp_path,
    )
    tumor_r4 = _apply_updated_segment_to_spec(tumor_r3, s3["updatedSegment"], out3)
    p3_step = {
        "revision": 4,
        "segmentId": "seg-2-tumor",
        "bboxIjk": s3["patchBboxIjk"],
        "beforeDigestSha256": s3["beforeDigestSha256"],
        "afterDigestSha256": s3["afterDigestSha256"],
        "beforeObjectDigestSha256": s3["beforeObjectDigestSha256"],
        "afterObjectDigestSha256": s3["afterObjectDigestSha256"],
        "encoding": s3["encoding"],
        "patchByteLength": s3["patchByteLength"],
        "patchSha256": s3["patchFileSha256"],
        "patchPayloadPath": str(out3 / s3["stagedPatchFileName"]),
    }

    out4 = tmp_path / "step4"
    s4 = apply_stroke_operation(
        regular_grid=grid,
        target_segment=tumor_r4,
        other_segments=[liver_spec],
        existing_overlap_summary=s3["overlapSummary"],
        stroke={
            "commandId": "cmd-erase-z9-full",
            "operation": "erase",
            "plane": "axial",
            "sliceIndex": 9,
            "pointsLPS": [_voxel_to_lps(grid, 7, 6, 9)],
            "radiusMm": 3.0,
            "clientPatchSuperseded": False,
        },
        output_dir=out4,
        allowed_root=tmp_path,
    )
    assert s4["voxelCountAfter"] == 0
    assert s4["updatedSegment"]["bboxIjk"] is None
    assert s4["updatedSegment"]["checkpointIndex"]["empty"] is True
    assert s4["updatedSegment"]["logicalMaskSha256"] == tumor_spec["logicalMaskSha256"]
    assert s4["overlapSummary"][0]["overlapVoxelCount"] == 0

    tumor_r5 = _apply_updated_segment_to_spec(tumor_r4, s4["updatedSegment"], out4)
    p4_step = {
        "revision": 5,
        "segmentId": "seg-2-tumor",
        "bboxIjk": s4["patchBboxIjk"],
        "beforeDigestSha256": s4["beforeDigestSha256"],
        "afterDigestSha256": s4["afterDigestSha256"],
        "beforeObjectDigestSha256": s4["beforeObjectDigestSha256"],
        "afterObjectDigestSha256": s4["afterObjectDigestSha256"],
        "encoding": s4["encoding"],
        "patchByteLength": s4["patchByteLength"],
        "patchSha256": s4["patchFileSha256"],
        "patchPayloadPath": str(out4 / s4["stagedPatchFileName"]),
    }

    # Replay full 4-patch chain forward from empty r1 -> r5!
    replayed = replay_segment_patch_chain(
        regular_grid=grid,
        anchor_segment=tumor_spec,
        patches=[p1_step, p2_step, p3_step, p4_step],
        allowed_root=tmp_path,
    )
    assert replayed["voxelCount"] == 0
    assert replayed["bboxIjk"] is None
    assert replayed["logicalMaskSha256"] == tumor_r5["logicalMaskSha256"]
    assert replayed["patchesReplayed"] == 4
    np.testing.assert_array_equal(replayed["mask"], tumor_init)

    # Now undo step 4 via history.applyPatch (empty -> non-empty inverse!)
    undo_out = tmp_path / "undo4"
    undo_res = run_history_apply_patch_operation(
        {
            "schemaVersion": 1,
            "action": "undo",
            "regularGrid": grid,
            "segments": [liver_spec, tumor_r5],
            "existingOverlapSummary": s4["overlapSummary"],
            "patches": [
                {
                    "segmentId": "seg-2-tumor",
                    "bboxIjk": p4_step["bboxIjk"],
                    "expectedBeforeDigestSha256": p4_step["afterDigestSha256"],
                    "expectedAfterDigestSha256": p4_step["beforeDigestSha256"],
                    "expectedBeforeObjectDigestSha256": p4_step["afterObjectDigestSha256"],
                    "expectedAfterObjectDigestSha256": p4_step["beforeObjectDigestSha256"],
                    "encoding": p4_step["encoding"],
                    "patchByteLength": p4_step["patchByteLength"],
                    "rleXorByteLength": s4["rleXorByteLength"],
                    "bitmapXorByteLength": s4["bitmapXorByteLength"],
                    "patchSha256": p4_step["patchSha256"],
                    "patchPayloadPath": p4_step["patchPayloadPath"],
                }
            ],
            "outputDir": str(undo_out),
            "allowedRoot": str(tmp_path),
        }
    )
    assert undo_res["preValueVerified"] is True
    assert len(undo_res["updatedSegments"]) == 1
    assert undo_res["updatedSegments"][0]["logicalMaskSha256"] == tumor_r4["logicalMaskSha256"]
    assert undo_res["updatedSegments"][0]["voxelCountAfter"] == tumor_r4["voxelCount"]
    # Verify Liver remained 100% untouched
    liver_decoded = MaskCheckpointReader(
        liver_spec["checkpointIndex"],
        pathlib.Path(liver_spec["checkpointPayloadPath"]).read_bytes(),
    ).decode_full_mask()
    np.testing.assert_array_equal(liver_decoded, liver_init)


def test_apply_patch_rejects_pre_value_mismatch(tmp_path: pathlib.Path) -> None:
    """Undo/redo MUST reject when current mask digest disagrees with expected pre-value."""
    grid = _make_anisotropic_grid(16, 16, 6)
    mask = np.zeros((6, 16, 16), dtype=np.uint8)
    mask[2, 5:10, 5:10] = 1
    seg = _make_segment_spec(
        tmp_path, grid, mask,
        segment_id="seg-1", segment_number=1, label="Seg1", tag="pre",
    )
    xor_crop = np.ones((1, 2, 2), dtype=np.uint8)
    enc, pbytes, rle_len, bmp_len = encode_optimal_xor_patch(xor_crop)
    pfile = tmp_path / "dummy.xor.bin"
    pfile.write_bytes(pbytes)

    with pytest.raises(AnnotationError) as exc_info:
        run_history_apply_patch_operation(
            {
                "schemaVersion": 1,
                "action": "undo",
                "regularGrid": grid,
                "segments": [seg],
                "existingOverlapSummary": [],
                "patches": [
                    {
                        "segmentId": "seg-1",
                        "bboxIjk": [5, 7, 5, 7, 2, 3],
                        "expectedBeforeDigestSha256": "0" * 64,  # Wrong pre-value!
                        "expectedAfterDigestSha256": "1" * 64,
                        "expectedBeforeObjectDigestSha256": "0" * 64,
                        "expectedAfterObjectDigestSha256": "1" * 64,
                        "encoding": enc,
                        "patchByteLength": len(pbytes),
                        "rleXorByteLength": rle_len,
                        "bitmapXorByteLength": bmp_len,
                        "patchSha256": hashlib.sha256(pbytes).hexdigest(),
                        "patchPayloadPath": str(pfile),
                    }
                ],
                "outputDir": str(tmp_path / "out"),
                "allowedRoot": str(tmp_path),
            }
        )
    assert exc_info.value.code == "REVISION_CONFLICT"
    assert exc_info.value.details["reason"] == "PRE_VALUE_DIGEST_MISMATCH"


def test_history_diff_and_restore_patch_emission(tmp_path: pathlib.Path) -> None:
    """Verify history.diff metrics (voxels, mm3/mL, slices, bbox) and restore patch emission."""
    grid = _make_anisotropic_grid(24, 24, 8)  # voxel vol = 0.5 * 1.0 * 2.0 = 1.0 mm3
    mask_a = np.zeros((8, 24, 24), dtype=np.uint8)
    mask_a[2:4, 6:12, 6:12] = 1  # 2 * 6 * 6 = 72 voxels
    mask_b = mask_a.copy()
    mask_b[2, 6:8, 6:8] = 0      # remove 4 voxels on z=2
    mask_b[5, 14:17, 14:17] = 1  # add 9 voxels on z=5

    seg_a = _make_segment_spec(tmp_path, grid, mask_a, segment_id="seg-1", segment_number=1, label="Liver", tag="a")
    seg_b = _make_segment_spec(tmp_path, grid, mask_b, segment_id="seg-1", segment_number=1, label="Liver", tag="b")

    # 1. Read-only diff a -> b
    diff_res = run_history_diff_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "fromSegments": [seg_a],
            "toSegments": [seg_b],
            "emitPatches": False,
            "allowedRoot": str(tmp_path),
        }
    )
    assert diff_res["unchanged"] is False
    assert diff_res["totals"]["addedVoxels"] == 9
    assert diff_res["totals"]["removedVoxels"] == 4
    assert diff_res["totals"]["netDeltaVoxels"] == 5
    assert diff_res["totals"]["volumeDeltaMm3"] == pytest.approx(5.0)
    assert diff_res["totals"]["volumeDeltaMl"] == pytest.approx(0.005)
    assert diff_res["segments"][0]["changedSlices"] == [2, 5]
    assert diff_res["segments"][0]["changedBboxIjk"] == [6, 17, 6, 17, 2, 6]
    per_slice = diff_res["segments"][0]["perSliceDiffs"]
    assert per_slice == [
        {
            "zIndex": 2,
            "addedVoxels": 0,
            "removedVoxels": 4,
            "netDeltaVoxels": -4,
            "voxelCountBefore": 36,
            "voxelCountAfter": 32,
            "changedBbox2d": [6, 8, 6, 8],
        },
        {
            "zIndex": 5,
            "addedVoxels": 9,
            "removedVoxels": 0,
            "netDeltaVoxels": 9,
            "voxelCountBefore": 0,
            "voxelCountAfter": 9,
            "changedBbox2d": [14, 17, 14, 17],
        },
    ]
    assert sum(s["addedVoxels"] for s in per_slice) == diff_res["segments"][0]["addedVoxels"]
    assert sum(s["removedVoxels"] for s in per_slice) == diff_res["segments"][0]["removedVoxels"]

    # 2. Identical diff a -> a returns unchanged=True
    same_res = run_history_diff_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "fromSegments": [seg_a],
            "toSegments": [seg_a],
            "emitPatches": False,
            "allowedRoot": str(tmp_path),
        }
    )
    assert same_res["unchanged"] is True
    assert same_res["totals"]["changedSegmentCount"] == 0
    assert same_res["segments"][0]["perSliceDiffs"] == []

    # 2b. verifyMasks=True forces real decode & independent recount even when from == to
    verified_res = run_history_diff_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "fromSegments": [seg_a],
            "toSegments": [seg_a],
            "emitPatches": False,
            "verifyMasks": True,
            "allowedRoot": str(tmp_path),
        }
    )
    assert verified_res["unchanged"] is True
    assert verified_res["segments"][0]["voxelCountAfter"] == 72
    assert verified_res["segments"][0]["afterDigestSha256"] == seg_a["logicalMaskSha256"]

    # 2c. verifyMasks=True catches corrupted checkpoint on disk even when from == to
    corrupt_copy = tmp_path / "corrupt_seg_a.d05.bin"
    raw_bytes = bytearray(pathlib.Path(seg_a["checkpointPayloadPath"]).read_bytes())
    raw_bytes[0] ^= 0xFF
    corrupt_copy.write_bytes(bytes(raw_bytes))
    seg_a_corrupt = {**seg_a, "checkpointPayloadPath": str(corrupt_copy)}
    with pytest.raises(AnnotationError) as corrupt_exc:
        run_history_diff_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "fromSegments": [seg_a_corrupt],
                "toSegments": [seg_a_corrupt],
                "emitPatches": False,
                "verifyMasks": True,
                "allowedRoot": str(tmp_path),
            }
        )
    assert corrupt_exc.value.code == "CORRUPT_ASSET"

    # 3. Restore patch emission (b -> a) stages reversible XOR patch!
    restore_dir = tmp_path / "restore_out"
    restore_res = run_history_diff_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "fromSegments": [seg_b],
            "toSegments": [seg_a],
            "emitPatches": True,
            "outputDir": str(restore_dir),
            "allowedRoot": str(tmp_path),
        }
    )
    assert len(restore_res["emittedPatches"]) == 1
    ep = restore_res["emittedPatches"][0]
    pbytes = (restore_dir / ep["stagedPatchFileName"]).read_bytes()
    reconstructed, _ = apply_xor_patch_to_mask(mask_b, pbytes, ep["patchBboxIjk"])
    np.testing.assert_array_equal(reconstructed, mask_a)


def test_corrupt_checkpoint_chunk_detection_and_intact_old_chain_recovery(
    tmp_path: pathlib.Path,
) -> None:
    """Bit-flip & truncate a newer checkpoint on disk; verify CORRUPT_ASSET + recovery along intact old chain."""
    grid = _make_anisotropic_grid(24, 24, 10)
    base_mask = np.zeros((10, 24, 24), dtype=np.uint8)
    base_mask[2:6, 8:16, 8:16] = 1
    base_spec = _make_segment_spec(
        tmp_path, grid, base_mask,
        segment_id="seg-1-liver", segment_number=1, label="Liver", tag="r1",
    )

    # Apply 3 sequential strokes creating r2, r3, r4
    cur_spec = base_spec
    patch_chain: list[dict[str, Any]] = []
    for idx, (vx, vy, vz) in enumerate([(17, 12, 3), (18, 12, 4), (19, 12, 5)], start=2):
        step_dir = tmp_path / f"r{idx}"
        res = apply_stroke_operation(
            regular_grid=grid,
            target_segment=cur_spec,
            other_segments=[],
            existing_overlap_summary=[],
            stroke={
                "commandId": f"cmd-s{idx}",
                "operation": "paint",
                "plane": "axial",
                "sliceIndex": vz,
                "pointsLPS": [_voxel_to_lps(grid, vx, vy, vz)],
                "radiusMm": 1.5,
                "clientPatchSuperseded": False,
            },
            output_dir=step_dir,
            allowed_root=tmp_path,
        )
        patch_chain.append(
            {
                "revision": idx,
                "segmentId": "seg-1-liver",
                "bboxIjk": res["patchBboxIjk"],
                "beforeDigestSha256": res["beforeDigestSha256"],
                "afterDigestSha256": res["afterDigestSha256"],
                "beforeObjectDigestSha256": res["beforeObjectDigestSha256"],
                "afterObjectDigestSha256": res["afterObjectDigestSha256"],
                "encoding": res["encoding"],
                "patchByteLength": res["patchByteLength"],
                "patchSha256": res["patchFileSha256"],
                "patchPayloadPath": str(step_dir / res["stagedPatchFileName"]),
            }
        )
        cur_spec = _apply_updated_segment_to_spec(cur_spec, res["updatedSegment"], step_dir)

    r4_expected_logical = cur_spec["logicalMaskSha256"]
    r4_expected_mask = MaskCheckpointReader(
        cur_spec["checkpointIndex"],
        pathlib.Path(cur_spec["checkpointPayloadPath"]).read_bytes(),
    ).decode_full_mask()

    # Corrupt r4's checkpoint file on disk with a real bit-flip in chunk 0!
    r4_ckpt_path = pathlib.Path(cur_spec["checkpointPayloadPath"])
    orig_bytes = r4_ckpt_path.read_bytes()
    corrupted = bytearray(orig_bytes)
    corrupted[0] ^= 0xAA
    r4_ckpt_path.write_bytes(bytes(corrupted))

    # Direct read MUST fail with CORRUPT_ASSET!
    with pytest.raises(MaskCodecError) as direct_exc:
        MaskCheckpointReader(cur_spec["checkpointIndex"], r4_ckpt_path.read_bytes()).decode_full_mask()
    assert direct_exc.value.code == "CORRUPT_ASSET"

    # Without fallbackChain, decode_or_recover MUST raise CORRUPT_ASSET
    with pytest.raises(AnnotationError) as no_fb_exc:
        decode_or_recover_segment_mask(
            regular_grid=grid,
            segment_spec=cur_spec,
            allowed_root=tmp_path,
        )
    assert no_fb_exc.value.code == "CORRUPT_ASSET"

    # WITH fallbackChain pointing to intact older r1 + 3 XOR patches, recovery succeeds with explicit diagnostic!
    cur_with_fallback = {
        **cur_spec,
        "fallbackChains": [
            {
                "anchorRevision": 1,
                "anchorCheckpointAssetId": base_spec["checkpointAssetId"],
                "anchorCheckpointIndex": base_spec["checkpointIndex"],
                "anchorCheckpointPayloadPath": base_spec["checkpointPayloadPath"],
                "anchorSliceDigestsSha256": base_spec["sliceDigestsSha256"],
                "anchorLogicalMaskSha256": base_spec["logicalMaskSha256"],
                "anchorObjectDigestSha256": base_spec["objectDigestSha256"],
                "patches": patch_chain,
            }
        ],
    }
    rec_mask, _rec_slices, rec_logical, _rec_obj, diags, replay_ms = decode_or_recover_segment_mask(
        regular_grid=grid,
        segment_spec=cur_with_fallback,
        allowed_root=tmp_path,
    )
    assert rec_logical == r4_expected_logical
    assert replay_ms >= 0.0
    np.testing.assert_array_equal(rec_mask, r4_expected_mask)
    assert len(diags) == 1
    assert diags[0]["code"] == "CORRUPT_ASSET"
    assert diags[0]["recoveredFromOldChain"] is True
    assert diags[0]["fallbackAnchorRevision"] == 1
    assert diags[0]["chunkIndex"] == 0

    # Also test truncated checkpoint block on disk!
    r4_ckpt_path.write_bytes(orig_bytes[: max(1, len(orig_bytes) // 3)])
    rec_mask2, _, rec_logical2, _, diags2, _ = decode_or_recover_segment_mask(
        regular_grid=grid,
        segment_spec=cur_with_fallback,
        allowed_root=tmp_path,
    )
    assert rec_logical2 == r4_expected_logical
    np.testing.assert_array_equal(rec_mask2, r4_expected_mask)
    assert diags2[0]["code"] == "CORRUPT_ASSET"
    assert diags2[0]["reason"] == "TRUNCATED_PAYLOAD"
    assert diags2[0]["recoveredFromOldChain"] is True


def test_compact_checkpoint_64_patch_chain_and_fault_modes_via_protocol(
    tmp_path: pathlib.Path,
) -> None:
    """Replay a real 64-stroke XOR patch chain, compact into D05 checkpoint, and test interrupt + corrupt-chunk fault modes via JSONL protocol."""
    grid = _make_anisotropic_grid(24, 24, 8)
    base_mask = np.zeros((8, 24, 24), dtype=np.uint8)
    base_spec = _make_segment_spec(
        tmp_path, grid, base_mask,
        segment_id="seg-1-liver", segment_number=1, label="Liver", tag="base",
    )

    cur_spec = base_spec
    patches: list[dict[str, Any]] = []
    for i in range(64):
        vx = 2 + (i % 20)
        vy = 2 + ((i // 20) * 5) % 20
        vz = i % 8
        step_dir = tmp_path / f"s{i}"
        res = apply_stroke_operation(
            regular_grid=grid,
            target_segment=cur_spec,
            other_segments=[],
            existing_overlap_summary=[],
            stroke={
                "commandId": f"cmd-{i}",
                "operation": "paint",
                "plane": "axial",
                "sliceIndex": vz,
                "pointsLPS": [_voxel_to_lps(grid, vx, vy, vz)],
                "radiusMm": 0.4,
                "clientPatchSuperseded": False,
            },
            output_dir=step_dir,
            allowed_root=tmp_path,
        )
        assert res["changed"] is True
        patches.append(
            {
                "revision": i + 2,
                "segmentId": "seg-1-liver",
                "bboxIjk": res["patchBboxIjk"],
                "beforeDigestSha256": res["beforeDigestSha256"],
                "afterDigestSha256": res["afterDigestSha256"],
                "beforeObjectDigestSha256": res["beforeObjectDigestSha256"],
                "afterObjectDigestSha256": res["afterObjectDigestSha256"],
                "encoding": res["encoding"],
                "patchByteLength": res["patchByteLength"],
                "patchSha256": res["patchFileSha256"],
                "patchPayloadPath": str(step_dir / res["stagedPatchFileName"]),
            }
        )
        cur_spec = _apply_updated_segment_to_spec(cur_spec, res["updatedSegment"], step_dir)

    assert len(patches) == 64

    compact_payload = {
        "schemaVersion": 1,
        "regularGrid": grid,
        "anchorRevision": 1,
        "targetRevision": 65,
        "segments": [
            {
                "anchorSegment": base_spec,
                "patches": patches,
                "expectedTargetSegment": {
                    "segmentId": "seg-1-liver",
                    "segmentNumber": 1,
                    "label": "Liver",
                    "voxelCount": cur_spec["voxelCount"],
                    "bboxIjk": cur_spec["bboxIjk"],
                    "sliceDigestsSha256": cur_spec["sliceDigestsSha256"],
                    "logicalMaskSha256": cur_spec["logicalMaskSha256"],
                    "objectDigestSha256": cur_spec["objectDigestSha256"],
                },
            }
        ],
        "outputDir": str(tmp_path / "compact_ok"),
        "allowedRoot": str(tmp_path),
    }

    # 1. Happy path via protocol.handle_message
    progress_events: list[dict[str, Any]] = []
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "compact-64",
            "type": "operation",
            "operation": "history.compactCheckpoint",
            "payload": compact_payload,
        },
        emit_progress=progress_events.append,
    )
    assert should_exit is False
    assert resp["ok"] is True
    result = resp["result"]
    assert result["totalPatchesReplayed"] == 64
    assert result["replayDurationMs"] >= 0.0
    assert result["encodeDurationMs"] >= 0.0
    assert result["segments"][0]["sliceDigestsVerified"] is True
    assert result["segments"][0]["logicalMaskSha256"] == cur_spec["logicalMaskSha256"]
    assert len(progress_events) >= 2

    # 2. Interrupted compaction write fails cleanly and reports intactOldChainPreserved
    resp_int, _ = handle_message(
        {
            "schemaVersion": 1,
            "id": "compact-int",
            "type": "operation",
            "operation": "history.compactCheckpoint",
            "payload": {
                **compact_payload,
                "outputDir": str(tmp_path / "compact_int"),
                "faultMode": "interrupt",
            },
        }
    )
    assert resp_int["ok"] is False
    assert resp_int["error"]["code"] == "WORKER_FAILED"
    assert resp_int["error"]["details"]["reason"] == "CHECKPOINT_WRITE_INTERRUPTED"
    assert resp_int["error"]["details"]["intactOldChainPreserved"] is True

    # 3. Corrupted compacted chunk fails verification with CORRUPT_ASSET!
    resp_corrupt, _ = handle_message(
        {
            "schemaVersion": 1,
            "id": "compact-corrupt",
            "type": "operation",
            "operation": "history.compactCheckpoint",
            "payload": {
                **compact_payload,
                "outputDir": str(tmp_path / "compact_corrupt"),
                "faultMode": "corrupt-chunk",
            },
        }
    )
    assert resp_corrupt["ok"] is False
    assert resp_corrupt["error"]["code"] == "CORRUPT_ASSET"
    assert resp_corrupt["error"]["details"]["intactOldChainPreserved"] is True
