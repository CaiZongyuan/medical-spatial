"""Tests for deterministic physical-mm stroke rasterization, XOR patching, and D05 updates (MS-20)."""

from __future__ import annotations

import pathlib
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.annotation import (
    AnnotationError,
    apply_stroke_operation,
    decode_xor_patch,
    encode_optimal_xor_patch,
    rasterize_physical_mm_stroke,
)
from medical_spatial_engine.mask_codec import decode_full_mask, encode_mask_checkpoint
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)


def _make_grid(
    dims_xyz: tuple[int, int, int],
    spacing_xyz: tuple[float, float, float],
    origin_lps: tuple[float, float, float] = (-100.0, -50.0, 20.0),
    frame_id: str = "frame-ms20-test",
) -> dict[str, Any]:
    sx, sy, sz = spacing_xyz
    ox, oy, oz = origin_lps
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
            sx, 0.0, 0.0, ox,
            0.0, sy, 0.0, oy,
            0.0, 0.0, sz, oz,
            0.0, 0.0, 0.0, 1.0,
        ],
        "storageOrder": "x-fastest",
        "dtype": "uint8",
    }


def _voxel_to_lps(grid: dict[str, Any], i: float, j: float, k: float) -> list[float]:
    m = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    p = (m @ np.array([i, j, k, 1.0], dtype=np.float64))[:3]
    return [float(p[0]), float(p[1]), float(p[2])]


def _build_segment_input(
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


def test_anisotropic_physical_mm_disk_and_capsule_rasterization_ground_truth() -> None:
    # Strongly anisotropic spacing: dx=0.5 mm, dy=1.0 mm, dz=2.0 mm
    grid = _make_grid((64, 48, 20), (0.5, 1.0, 2.0))
    cx, cy, cz = 30, 24, 10
    center_lps = _voxel_to_lps(grid, cx, cy, cz)
    radius_mm = 5.0

    # Axial disk: physical 5 mm radius => x semi-axis = 10 voxels, y semi-axis = 5 voxels
    hz, hy, hx = rasterize_physical_mm_stroke(
        regular_grid=grid,
        plane="axial",
        slice_index=cz,
        points_lps=[center_lps],
        radius_mm=radius_mm,
    )
    assert np.all(hz == cz)
    hit_set = set(zip(hx.tolist(), hy.tolist(), hz.tolist()))

    # Independent mathematical ground truth over full slice
    expected_set: set[tuple[int, int, int]] = set()
    for y in range(48):
        for x in range(64):
            dist_mm = np.hypot((x - cx) * 0.5, (y - cy) * 1.0)
            if dist_mm <= radius_mm + 1e-9:
                expected_set.add((x, y, cz))

    assert hit_set == expected_set
    # Confirm anisotropic ellipse: (cx+10, cy) is inside, (cx, cy+6) is outside!
    assert (cx + 10, cy, cz) in hit_set
    assert (cx + 11, cy, cz) not in hit_set
    assert (cx, cy + 5, cz) in hit_set
    assert (cx, cy + 6, cz) not in hit_set

    # Coronal capsule across Z (dz=2.0 mm, dx=0.5 mm): radius=4.0 mm => dz span +/-2, dx span +/-8
    p0 = _voxel_to_lps(grid, 20, 15, 8)
    p1 = _voxel_to_lps(grid, 30, 15, 8)
    chz, chy, chx = rasterize_physical_mm_stroke(
        regular_grid=grid,
        plane="coronal",
        slice_index=15,
        points_lps=[p0, p1],
        radius_mm=4.0,
    )
    assert np.all(chy == 15)
    assert int(chz.min()) == 6
    assert int(chz.max()) == 10
    assert int(chx.min()) == 12
    assert int(chx.max()) == 38


def test_apply_stroke_incremental_digests_overlap_invariance_and_client_patch_once(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((64, 64, 16), (0.78125, 0.78125, 1.5))
    mask_liver = np.zeros((16, 64, 64), dtype=np.uint8)
    mask_liver[4:12, 16:48, 16:48] = 1
    mask_tumor = np.zeros((16, 64, 64), dtype=np.uint8)
    mask_tumor[6:10, 26:36, 26:36] = 1  # fully inside liver

    init_dir = tmp_path / "init"
    init_dir.mkdir()
    seg_liver = _build_segment_input(
        mask_liver, grid, seg_id="seg-1-liver", seg_num=1, label="Liver", out_dir=init_dir
    )
    seg_tumor = _build_segment_input(
        mask_tumor, grid, seg_id="seg-2-tumor", seg_num=2, label="Tumor", out_dir=init_dir
    )
    initial_overlap = int(np.count_nonzero((mask_liver > 0) & (mask_tumor > 0)))
    assert initial_overlap == seg_tumor["voxelCount"]
    voxel_vol = 0.78125 * 0.78125 * 1.5
    existing_overlaps = [
        {
            "segmentIds": ["seg-1-liver", "seg-2-tumor"],
            "segmentNumbers": [1, 2],
            "segmentLabels": ["Liver", "Tumor"],
            "overlapVoxelCount": initial_overlap,
            "overlapVolumeMm3": round(initial_overlap * voxel_vol, 6),
            "overlapVolumeMl": round(initial_overlap * voxel_vol / 1000.0, 6),
            "relation": "a_contains_b",
        }
    ]

    # Paint Tumor on z=8 partly outside its old bbox (still inside Liver) AND pass clientPatchSuperseded=True
    out_dir = tmp_path / "stroke1"
    center_lps = _voxel_to_lps(grid, 38, 30, 8)
    res1 = apply_stroke_operation(
        regular_grid=grid,
        target_segment=seg_tumor,
        other_segments=[seg_liver],
        existing_overlap_summary=existing_overlaps,
        stroke={
            "commandId": "cmd-paint-1",
            "operation": "paint",
            "plane": "axial",
            "sliceIndex": 8,
            "pointsLPS": [center_lps],
            "radiusMm": 3.5,
            "clientPatchSuperseded": True,
        },
        output_dir=out_dir,
        allowed_input_root=init_dir,
        allowed_output_root=out_dir,
    )

    assert res1["changed"] is True
    assert res1["noChange"] is False
    assert res1["authoritativeAppliedOnce"] is True
    assert res1["clientPatchSuperseded"] is True
    assert res1["addedVoxels"] > 0
    assert res1["removedVoxels"] == 0
    assert res1["changedSlices"] == [8]
    # ONLY slice 8 recomputed out of 16 slices!
    assert res1["recomputedSlices"] == [8]

    # Verify unchanged slice digests are 100% identical to before
    for z in range(16):
        if z == 8:
            assert res1["updatedSegment"]["sliceDigestsSha256"][z] != seg_tumor["sliceDigestsSha256"][z]
        else:
            assert res1["updatedSegment"]["sliceDigestsSha256"][z] == seg_tumor["sliceDigestsSha256"][z]

    # Independent full-volume decode & recount verification
    ckpt_bytes = (out_dir / res1["updatedSegment"]["stagedCheckpointFileName"]).read_bytes()
    decoded_after = decode_full_mask(res1["updatedSegment"]["checkpointIndex"], ckpt_bytes)
    full_digests, full_logical_sha = compute_slice_digests_and_logical_sha256(decoded_after)
    assert full_digests == res1["updatedSegment"]["sliceDigestsSha256"]
    assert full_logical_sha == res1["afterDigestSha256"]
    assert int(np.count_nonzero(decoded_after)) == res1["voxelCountAfter"]
    assert res1["voxelCountBefore"] + res1["addedVoxels"] - res1["removedVoxels"] == res1["voxelCountAfter"]

    # Verify XOR patch roundtrip (forward & reverse!)
    px0, px1, py0, py1, pz0, pz1 = res1["patchBboxIjk"]
    patch_bytes = (out_dir / res1["stagedPatchFileName"]).read_bytes()
    enc_name, xor_crop = decode_xor_patch(patch_bytes, (px1 - px0, py1 - py0, pz1 - pz0))
    assert enc_name == res1["encoding"]
    assert res1["patchByteLength"] == min(res1["rleXorByteLength"], res1["bitmapXorByteLength"])
    reconstructed = mask_tumor.copy()
    reconstructed[pz0:pz1, py0:py1, px0:px1] ^= xor_crop
    assert np.array_equal(reconstructed, decoded_after)
    reversed_back = decoded_after.copy()
    reversed_back[pz0:pz1, py0:py1, px0:px1] ^= xor_crop
    assert np.array_equal(reversed_back, mask_tumor)

    # Verify Liver overlap updated accurately & Liver mask completely untouched
    expected_overlap_after = int(np.count_nonzero((mask_liver > 0) & (decoded_after > 0)))
    assert res1["overlapSummary"][0]["overlapVoxelCount"] == expected_overlap_after
    assert res1["overlapSummary"][0]["overlapVoxelCount"] > initial_overlap

    # Stroke 2: Exact same paint again => clean NO-OP (0 voxels changed, no files written)
    seg_tumor_v2 = {
        **seg_tumor,
        "voxelCount": res1["voxelCountAfter"],
        "sliceDigestsSha256": res1["updatedSegment"]["sliceDigestsSha256"],
        "logicalMaskSha256": res1["updatedSegment"]["logicalMaskSha256"],
        "objectDigestSha256": res1["updatedSegment"]["objectDigestSha256"],
        "checkpointIndex": res1["updatedSegment"]["checkpointIndex"],
        "checkpointPayloadPath": str(out_dir / res1["updatedSegment"]["stagedCheckpointFileName"]),
    }
    out_dir_noop = tmp_path / "stroke_noop"
    res_noop = apply_stroke_operation(
        regular_grid=grid,
        target_segment=seg_tumor_v2,
        other_segments=[seg_liver],
        existing_overlap_summary=res1["overlapSummary"],
        stroke={
            "commandId": "cmd-noop",
            "operation": "paint",
            "plane": "axial",
            "sliceIndex": 8,
            "pointsLPS": [center_lps],
            "radiusMm": 3.5,
        },
        output_dir=out_dir_noop,
        allowed_input_root=tmp_path,
        allowed_output_root=out_dir_noop,
    )
    assert res_noop["changed"] is False
    assert res_noop["noChange"] is True
    assert res_noop["addedVoxels"] == 0
    assert res_noop["removedVoxels"] == 0
    assert res_noop["changedSlices"] == []
    assert res_noop["recomputedSlices"] == []
    assert res_noop["stagedPatchFileName"] is None
    assert res_noop["updatedSegment"]["stagedCheckpointFileName"] is None
    assert not out_dir_noop.exists()


def test_xor_patch_encoding_selects_smaller_of_rle_and_bitmap() -> None:
    # Sparse XOR crop (2 distant voxels in 1x64x64) -> rle-xor must win
    sparse = np.zeros((1, 64, 64), dtype=np.uint8)
    sparse[0, 0, 0] = 1
    sparse[0, 63, 63] = 1
    enc_s, bytes_s, rle_len_s, bmp_len_s = encode_optimal_xor_patch(sparse)
    assert enc_s == "rle-xor"
    assert rle_len_s < bmp_len_s
    assert len(bytes_s) == rle_len_s
    dec_enc_s, dec_s = decode_xor_patch(bytes_s, (64, 64, 1))
    assert dec_enc_s == "rle-xor"
    assert np.array_equal(dec_s, sparse)

    # Dense checkerboard XOR crop (1x32x32 alternating bits) -> bitmap-xor must win
    yy, xx = np.indices((32, 32))
    checker = ((xx + yy) % 2).astype(np.uint8)[np.newaxis, :, :]
    enc_d, bytes_d, rle_len_d, bmp_len_d = encode_optimal_xor_patch(checker)
    assert enc_d == "bitmap-xor"
    assert bmp_len_d < rle_len_d
    assert len(bytes_d) == bmp_len_d
    dec_enc_d, dec_d = decode_xor_patch(bytes_d, (32, 32, 1))
    assert dec_enc_d == "bitmap-xor"
    assert np.array_equal(dec_d, checker)


def test_stroke_rejects_out_of_bounds_out_of_roi_and_excessive_radius(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((32, 32, 10), (1.0, 1.0, 1.0))

    # 1. Out of volume bounds (near x=0 edge with radius=3mm)
    edge_lps = _voxel_to_lps(grid, 1, 16, 5)
    with pytest.raises(AnnotationError) as exc_oob:
        rasterize_physical_mm_stroke(
            regular_grid=grid,
            plane="axial",
            slice_index=5,
            points_lps=[edge_lps],
            radius_mm=3.0,
        )
    assert exc_oob.value.code == "INVALID_ARGUMENT"
    assert exc_oob.value.details["reason"] == "STROKE_OUT_OF_VOLUME_BOUNDS"

    # 2. Outside authorized roiIjk => PERMISSION_DENIED
    center_lps = _voxel_to_lps(grid, 16, 16, 5)
    with pytest.raises(AnnotationError) as exc_roi:
        rasterize_physical_mm_stroke(
            regular_grid=grid,
            plane="axial",
            slice_index=5,
            points_lps=[center_lps],
            radius_mm=5.0,
            roi_ijk=[14, 19, 14, 19, 4, 7],
        )
    assert exc_roi.value.code == "PERMISSION_DENIED"
    assert exc_roi.value.details["reason"] == "STROKE_OUT_OF_ROI"

    # 3. Excessive radiusMm > 200 => LIMIT_EXCEEDED
    with pytest.raises(AnnotationError) as exc_lim:
        rasterize_physical_mm_stroke(
            regular_grid=grid,
            plane="axial",
            slice_index=5,
            points_lps=[center_lps],
            radius_mm=250.0,
        )
    assert exc_lim.value.code == "LIMIT_EXCEEDED"
    assert exc_lim.value.details["reason"] == "STROKE_RADIUS_LIMIT_EXCEEDED"

    # 4. Off-slice point => INVALID_ARGUMENT
    wrong_z_lps = _voxel_to_lps(grid, 16, 16, 7)
    with pytest.raises(AnnotationError) as exc_plane:
        rasterize_physical_mm_stroke(
            regular_grid=grid,
            plane="axial",
            slice_index=5,
            points_lps=[wrong_z_lps],
            radius_mm=2.0,
        )
    assert exc_plane.value.code == "INVALID_ARGUMENT"
    assert exc_plane.value.details["reason"] == "STROKE_POINT_OFF_SLICE"

    # 5. Protocol JSONL dispatch for annotation.applyStroke
    mask = np.zeros((10, 32, 32), dtype=np.uint8)
    seg = _build_segment_input(mask, grid, seg_id="seg-1", seg_num=1, label="Test", out_dir=tmp_path)
    out_dir = tmp_path / "proto-out"
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "stroke-proto-1",
            "type": "operation",
            "operation": "annotation.applyStroke",
            "payload": {
                "schemaVersion": 1,
                "regularGrid": grid,
                "targetSegment": seg,
                "otherSegments": [],
                "existingOverlapSummary": [],
                "stroke": {
                    "commandId": "cmd-proto",
                    "operation": "paint",
                    "plane": "axial",
                    "sliceIndex": 5,
                    "pointsLPS": [center_lps],
                    "radiusMm": 2.0,
                    "clientPatchSuperseded": False,
                },
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["operation"] == "annotation.applyStroke"
    assert resp["result"]["addedVoxels"] == 13  # 2D disk of radius 2 on 1mm grid = 13 voxels
    assert resp["result"]["recomputedSlices"] == [5]


def test_sagittal_erase_and_empty_mask_transition(tmp_path: pathlib.Path) -> None:
    grid = _make_grid((24, 24, 12), (1.0, 1.0, 1.5))
    mask = np.zeros((12, 24, 24), dtype=np.uint8)
    mask[4:8, 10:15, 12] = 1  # single sagittal plane x=12

    init_dir = tmp_path / "init"
    init_dir.mkdir()
    seg = _build_segment_input(mask, grid, seg_id="seg-1", seg_num=1, label="Sag", out_dir=init_dir)
    assert seg["voxelCount"] == 20

    # Erase entire sagittal patch with large enough radius inside volume
    out_dir = tmp_path / "erase"
    center_lps = _voxel_to_lps(grid, 12, 12, 5.5)
    res = apply_stroke_operation(
        regular_grid=grid,
        target_segment=seg,
        other_segments=[],
        existing_overlap_summary=[],
        stroke={
            "commandId": "cmd-erase-all",
            "operation": "erase",
            "plane": "sagittal",
            "sliceIndex": 12,
            "pointsLPS": [center_lps],
            "radiusMm": 6.0,
        },
        output_dir=out_dir,
        allowed_input_root=init_dir,
        allowed_output_root=out_dir,
    )
    assert res["changed"] is True
    assert res["addedVoxels"] == 0
    assert res["removedVoxels"] == 20
    assert res["voxelCountAfter"] == 0
    assert res["changedSlices"] == [4, 5, 6, 7]
    assert res["recomputedSlices"] == [4, 5, 6, 7]
    assert res["updatedSegment"]["checkpointIndex"]["empty"] is True
    assert res["updatedSegment"]["stagedCheckpointFileName"] is None
    assert res["updatedSegment"]["bboxIjk"] is None

    # Verify independent full-volume recount of empty mask
    empty_full = np.zeros((12, 24, 24), dtype=np.uint8)
    full_digests, full_logical = compute_slice_digests_and_logical_sha256(empty_full)
    assert full_digests == res["updatedSegment"]["sliceDigestsSha256"]
    assert full_logical == res["afterDigestSha256"]


def _find_crlm_root() -> pathlib.Path:
    for parent in pathlib.Path(__file__).resolve().parents:
        candidate = parent / ".scratch" / "data" / "tcia-crlm"
        if (candidate / "ct").exists() and (candidate / "seg").exists():
            return candidate
    return pathlib.Path("__missing_crlm__")


CRLM_ROOT = _find_crlm_root()


@pytest.mark.skipif(
    not (CRLM_ROOT / "ct").exists() or not (CRLM_ROOT / "seg").exists(),
    reason="Local TCIA CRLM-CT-1005 dataset not present.",
)
def test_real_crlm_ct_1005_tumor1_stroke_recomputes_only_z87_and_preserves_liver(
    tmp_path: pathlib.Path,
) -> None:
    from medical_spatial_engine.dicom_decode import run_dicom_decode_ct_operation
    from medical_spatial_engine.seg_import import import_binary_seg_for_ct

    ct_out = tmp_path / "ct"
    ct_res = run_dicom_decode_ct_operation(
        {
            "schemaVersion": 1,
            "ctDir": str(CRLM_ROOT / "ct"),
            "outputDir": str(ct_out),
            "allowedInputRoot": str(CRLM_ROOT),
            "allowedOutputRoot": str(ct_out),
        }
    )
    seg_files = list((CRLM_ROOT / "seg").glob("*.dcm"))
    assert len(seg_files) == 1
    seg_out = tmp_path / "seg"
    seg_res = import_binary_seg_for_ct(
        seg_file=seg_files[0],
        output_dir=seg_out,
        target_ct={
            "studyInstanceUid": ct_res["studyInstanceUid"],
            "seriesInstanceUid": ct_res["seriesInstanceUid"],
            "frameOfReferenceUid": ct_res["frameOfReferenceUid"],
            "regularGrid": ct_res["regularGrid"],
            "slices": [
                {
                    "zIndex": s["zIndex"],
                    "sopInstanceUid": s["sopInstanceUid"],
                    "instanceNumber": s["instanceNumber"],
                    "imagePositionPatient": s["imagePositionPatient"],
                }
                for s in ct_res["slices"]
            ],
        },
        allowed_input_root=CRLM_ROOT,
        allowed_output_root=seg_out,
    )

    grid = seg_res["regularGrid"]
    seg_by_label = {s["label"]: s for s in seg_res["segments"]}
    tumor = seg_by_label["Tumor_1"]
    liver = seg_by_label["Liver"]
    assert tumor["voxelCount"] == 52_187
    assert liver["voxelCount"] == 1_413_327

    target_input = {
        **tumor,
        "checkpointPayloadPath": str(seg_out / tumor["stagedCheckpointFileName"]),
    }
    others_input = [
        {
            **s,
            "checkpointPayloadPath": (
                str(seg_out / s["stagedCheckpointFileName"])
                if s["stagedCheckpointFileName"]
                else None
            ),
        }
        for s in seg_res["segments"]
        if s["segmentId"] != tumor["segmentId"]
    ]

    # Paint near Tumor_1 border on z=87 (anisotropic 0.78125 x 0.78125 x 1.5 mm)
    # Tumor_1 bbox is [92, 155, 122, 206, 71, 101]; point [155, 165, 87] expands Tumor_1 inside Liver
    stroke_out = tmp_path / "stroke_crlm"
    pt_lps = _voxel_to_lps(grid, 155, 165, 87)
    res = apply_stroke_operation(
        regular_grid=grid,
        target_segment=target_input,
        other_segments=others_input,
        existing_overlap_summary=seg_res["overlapSummary"],
        stroke={
            "commandId": "cmd-crlm-paint",
            "operation": "paint",
            "plane": "axial",
            "sliceIndex": 87,
            "pointsLPS": [pt_lps],
            "radiusMm": 5.0,
        },
        output_dir=stroke_out,
        allowed_input_root=seg_out,
        allowed_output_root=stroke_out,
    )

    assert res["changed"] is True
    assert res["addedVoxels"] > 0
    assert res["removedVoxels"] == 0
    assert res["changedSlices"] == [87]
    # Proves ONLY 1 of 141 slices was recomputed!
    assert res["recomputedSlices"] == [87]
    assert res["voxelCountAfter"] == 52_187 + res["addedVoxels"]

    # Independent full-volume decode & recount of Tumor_1 AND Liver ∩ Tumor_1 overlap
    tumor_after = decode_full_mask(
        res["updatedSegment"]["checkpointIndex"],
        (stroke_out / res["updatedSegment"]["stagedCheckpointFileName"]).read_bytes(),
    )
    liver_mask = decode_full_mask(
        liver["checkpointIndex"],
        (seg_out / liver["stagedCheckpointFileName"]).read_bytes(),
    )
    assert int(np.count_nonzero(tumor_after)) == res["voxelCountAfter"]
    full_digests, full_logical = compute_slice_digests_and_logical_sha256(tumor_after)
    assert full_digests == res["updatedSegment"]["sliceDigestsSha256"]
    assert full_logical == res["afterDigestSha256"]

    liver_tumor_ov = next(
        o
        for o in res["overlapSummary"]
        if set(o["segmentLabels"]) == {"Liver", "Tumor_1"}
    )
    assert liver_tumor_ov["overlapVoxelCount"] == int(
        np.count_nonzero((liver_mask > 0) & (tumor_after > 0))
    )

