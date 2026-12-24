"""TDD unit tests for D3 Phase 4 P1 deterministic spatial operators (zero extra Python deps).

Covers:
1. Physical-mm SDF morphology (dilate/erode/open/close/fillHoles) on anisotropic grids + strict roiIjk clipping
2. Connected component filtering (keep-largest, keep-top-k, min-volume-mm3, 6/18/26 connectivity) + roiIjk
3. Centroid-aligned 2D SDF sparse key-slice interpolation + bit-for-bit key-slice preservation
4. Bounded region growing (connected-threshold & confidence-connected) + maxRadiusMm clip + maxGrowthVoxels leak fuse
5. Rigid & Affine registration (Mattes MI, Euler3D/Affine) + landmark error <= 1e-2 mm + inverse error <= 1e-6 + transformPoint interop
6. DICOM SEG LABELMAP & explicit-threshold FRACTIONAL import (fail-closed without threshold)
7. Vascular territory Voronoi partitioning (exact volume conservation) & ridge centerline (Dijkstra medial path)
"""

from __future__ import annotations

import math
import pathlib
from typing import Any

import numpy as np
import pydicom
import pytest
import SimpleITK as sitk
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import (
    CTImageStorage,
    ExplicitVRLittleEndian,
    SegmentationStorage,
    UID,
)

from medical_spatial_engine.annotation import (
    _decode_segment_full_mask,
    count_voxels_outside_roi_polygon,
)
from medical_spatial_engine.dicom_decode import (
    DicomDecodeError,
    contains_local_filesystem_path,
)
from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.p1_operators import (
    P1OperatorError,
    run_segmentation_filter_islands_operation,
    run_segmentation_interpolate_operation,
    run_segmentation_morphology_operation,
    run_segmentation_region_grow_operation,
    run_spatial_register_operation,
    run_vascular_territory_operation,
)
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_slice_digests_and_logical_sha256,
    import_binary_seg_for_ct,
)
from medical_spatial_engine.spatial_transform import (
    run_spatial_resample_operation,
    run_spatial_transform_point_operation,
)


def _make_grid(
    nx: int,
    ny: int,
    nz: int,
    spacing: tuple[float, float, float] = (1.0, 1.0, 1.0),
    origin: tuple[float, float, float] = (0.0, 0.0, 0.0),
    frame_id: str = "frame-p1-test",
    dtype: str = "int16",
) -> dict[str, Any]:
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
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _stage_segment(
    base_dir: pathlib.Path,
    grid: dict[str, Any],
    mask_zyx: np.ndarray,
    *,
    segment_id: str = "seg-1-target",
    segment_number: int = 1,
    label: str = "Target",
) -> dict[str, Any]:
    base_dir.mkdir(parents=True, exist_ok=True)
    manifest, payload = encode_mask_checkpoint(
        mask_zyx.astype(np.uint8),
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=label,
    )
    slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask_zyx)
    ckpt_path: str | None = None
    if not manifest["empty"]:
        p = base_dir / f"{segment_id}.d05.bin"
        p.write_bytes(payload)
        ckpt_path = str(p)
    return {
        "segmentId": segment_id,
        "segmentNumber": segment_number,
        "label": label,
        "checkpointIndex": manifest,
        "checkpointPayloadPath": ckpt_path,
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_sha,
    }


def _decode_staged_segment_result(
    out_dir: pathlib.Path,
    seg_res: dict[str, Any],
) -> np.ndarray:
    ckpt_name = seg_res["stagedCheckpointFileName"]
    ckpt_path = str(out_dir / ckpt_name) if ckpt_name else None
    return _decode_segment_full_mask(
        seg_res["checkpointIndex"],
        ckpt_path,
        allowed_root=out_dir,
        allowed_input_root=out_dir,
    )


def _stage_volume(
    base_dir: pathlib.Path,
    name: str,
    arr_zyx: np.ndarray,
    grid: dict[str, Any],
    *,
    rescale_slope: float = 1.0,
    rescale_intercept: float = 0.0,
) -> dict[str, Any]:
    base_dir.mkdir(parents=True, exist_ok=True)
    p = base_dir / f"{name}.raw"
    p.write_bytes(np.ascontiguousarray(arr_zyx).tobytes(order="C"))
    return {
        "volumePath": str(p),
        "regularGrid": grid,
        "rescaleSlope": rescale_slope,
        "rescaleIntercept": rescale_intercept,
    }


# =============================================================================
# 1. Physical-mm SDF Morphology (segmentation.morphology)
# =============================================================================


def test_morphology_anisotropic_physical_mm_dilate_erode_open_close_fill_and_roi(
    tmp_path: pathlib.Path,
) -> None:
    """Verify exact physical-mm radii on anisotropic [0.5, 0.5, 2.0] mm grid and strict roiIjk clipping."""
    nx, ny, nz = 25, 25, 9
    spacing = (0.5, 0.5, 2.0)
    grid = _make_grid(nx, ny, nz, spacing=spacing, origin=(-10.0, -20.0, -30.0))

    # A. Single-voxel dilation at r=1.0 mm -> X/Y +/-2 voxels, Z +/-0 voxels!
    single = np.zeros((nz, ny, nx), dtype=np.uint8)
    single[4, 12, 12] = 1
    seg_single = _stage_segment(tmp_path / "in_single", grid, single)

    out_d1 = tmp_path / "out_d1"
    res_d1 = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_single,
            "operation": "dilate",
            "radiusMm": 1.0,
            "outputDir": str(out_d1),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_d1),
        }
    )
    mask_d1 = _decode_staged_segment_result(out_d1, res_d1["updatedSegment"])
    # Exact Euclidean ball in physical mm around (12, 12, 4)
    zz, yy, xx = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
    dist_mm = np.sqrt(((xx - 12) * 0.5) ** 2 + ((yy - 12) * 0.5) ** 2 + ((zz - 4) * 2.0) ** 2)
    expected_d1 = (dist_mm <= 1.0 + 1e-6).astype(np.uint8)
    assert np.array_equal(mask_d1, expected_d1)
    # Z must NOT expand since spacing_z=2.0 > 1.0
    assert np.count_nonzero(mask_d1[3]) == 0
    assert np.count_nonzero(mask_d1[5]) == 0
    assert mask_d1[4, 12, 10] == 1 and mask_d1[4, 12, 14] == 1
    assert mask_d1[4, 12, 9] == 0 and mask_d1[4, 12, 15] == 0

    # B. Single-voxel dilation at r=2.0 mm -> Z expands +/-1 slice, X/Y +/-4 voxels!
    out_d2 = tmp_path / "out_d2"
    res_d2 = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_single,
            "operation": "dilate",
            "radiusMm": 2.0,
            "outputDir": str(out_d2),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_d2),
        }
    )
    mask_d2 = _decode_staged_segment_result(out_d2, res_d2["updatedSegment"])
    expected_d2 = (dist_mm <= 2.0 + 1e-6).astype(np.uint8)
    assert np.array_equal(mask_d2, expected_d2)
    assert mask_d2[3, 12, 12] == 1 and mask_d2[5, 12, 12] == 1
    assert mask_d2[2, 12, 12] == 0 and mask_d2[6, 12, 12] == 0

    # C. Anisotropic erosion on box: r=1.0 mm erodes X/Y by 2 voxels each side, Z by 0 slices!
    box = np.zeros((nz, ny, nx), dtype=np.uint8)
    box[2:7, 6:19, 6:19] = 1
    seg_box = _stage_segment(tmp_path / "in_box", grid, box)

    out_e1 = tmp_path / "out_e1"
    res_e1 = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_box,
            "operation": "erode",
            "radiusMm": 1.0,
            "outputDir": str(out_e1),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_e1),
        }
    )
    mask_e1 = _decode_staged_segment_result(out_e1, res_e1["updatedSegment"])
    # Z slices 2..6 MUST survive at center (12, 12) because 1.0 mm < 2.0 mm Z spacing!
    assert mask_e1[2, 12, 12] == 1 and mask_e1[6, 12, 12] == 1
    # X/Y eroded by 2 voxels (1.0 mm) each side -> [8..16] survive, 6,7,17,18 removed
    assert mask_e1[4, 12, 8] == 1 and mask_e1[4, 12, 16] == 1
    assert mask_e1[4, 12, 7] == 0 and mask_e1[4, 12, 17] == 0

    # D. Erosion at r=2.0 mm erodes Z by 1 slice each side (z=2 and z=6 removed, z=3..5 survive)
    out_e2 = tmp_path / "out_e2"
    res_e2 = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_box,
            "operation": "erode",
            "radiusMm": 2.0,
            "outputDir": str(out_e2),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_e2),
        }
    )
    mask_e2 = _decode_staged_segment_result(out_e2, res_e2["updatedSegment"])
    assert np.count_nonzero(mask_e2[2]) == 0 and np.count_nonzero(mask_e2[6]) == 0
    assert mask_e2[3, 12, 12] == 1 and mask_e2[5, 12, 12] == 1

    # E. Open removes thin 1-voxel protrusion while keeping main body; Close bridges 1-mm gap
    open_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    open_mask[3:6, 8:17, 8:17] = 1
    open_mask[4, 12, 17:22] = 1  # 1-voxel-thin tail (0.5 mm thick)
    seg_open = _stage_segment(tmp_path / "in_open", grid, open_mask)
    out_open = tmp_path / "out_open"
    res_open = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_open,
            "operation": "open",
            "radiusMm": 1.0,
            "outputDir": str(out_open),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_open),
        }
    )
    mask_open = _decode_staged_segment_result(out_open, res_open["updatedSegment"])
    assert mask_open[4, 12, 12] == 1
    assert np.count_nonzero(mask_open[4, 12, 18:22]) == 0

    close_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    close_mask[3:6, 8:17, 6:11] = 1
    close_mask[3:6, 8:17, 13:18] = 1  # 2-voxel (1.0 mm) gap at x=11, 12
    seg_close = _stage_segment(tmp_path / "in_close", grid, close_mask)
    out_close = tmp_path / "out_close"
    res_close = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_close,
            "operation": "close",
            "radiusMm": 1.0,
            "outputDir": str(out_close),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_close),
        }
    )
    mask_close = _decode_staged_segment_result(out_close, res_close["updatedSegment"])
    # Gap bridged & extensive (close(M) >= M)
    assert mask_close[4, 12, 11] == 1 and mask_close[4, 12, 12] == 1
    assert np.all(mask_close[close_mask > 0] == 1)

    # F. FillHoles (3D enclosed cavity)
    hollow = np.zeros((nz, ny, nx), dtype=np.uint8)
    hollow[2:7, 6:19, 6:19] = 1
    hollow[3:6, 10:15, 10:15] = 0  # enclosed 3D hole
    seg_hollow = _stage_segment(tmp_path / "in_hollow", grid, hollow)
    out_fill = tmp_path / "out_fill"
    res_fill = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_hollow,
            "operation": "fillHoles",
            "outputDir": str(out_fill),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_fill),
        }
    )
    mask_fill = _decode_staged_segment_result(out_fill, res_fill["updatedSegment"])
    assert np.all(mask_fill[3:6, 10:15, 10:15] == 1)
    assert np.array_equal(mask_fill, box)

    # G. Strict roiIjk clipping: voxels outside roiIjk MUST stay bit-for-bit identical!
    roi_src = np.zeros((nz, ny, nx), dtype=np.uint8)
    roi_src[4, 12, 12] = 1
    roi_src[1, 3, 3] = 1  # outside roiIjk -> MUST NOT dilate or change!
    seg_roi = _stage_segment(tmp_path / "in_roi", grid, roi_src)
    roi = [11, 15, 11, 15, 3, 6]
    out_roi = tmp_path / "out_roi"
    res_roi = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_roi,
            "operation": "dilate",
            "radiusMm": 2.0,
            "roiIjk": roi,
            "outputDir": str(out_roi),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_roi),
        }
    )
    mask_roi = _decode_staged_segment_result(out_roi, res_roi["updatedSegment"])
    roi_mask = np.zeros_like(roi_src, dtype=bool)
    roi_mask[roi[4]:roi[5], roi[2]:roi[3], roi[0]:roi[1]] = True
    assert np.array_equal(mask_roi[~roi_mask], roi_src[~roi_mask])
    assert mask_roi[4, 12, 14] == 1  # dilated inside ROI
    assert mask_roi[4, 12, 15] == 0  # clipped at ROI edge x=15
    assert mask_roi[1, 3, 3] == 1 and mask_roi[1, 3, 4] == 0  # outside ROI untouched!


# =============================================================================
# 2. Connected Component Filtering (segmentation.filterIslands)
# =============================================================================


def test_filter_islands_modes_connectivity_and_roi(tmp_path: pathlib.Path) -> None:
    """Verify keep-largest, keep-top-k, min-volume-mm3, 6 vs 26 connectivity, and roiIjk preservation."""
    nx, ny, nz = 24, 24, 12
    grid = _make_grid(nx, ny, nz, spacing=(1.0, 1.0, 2.0))  # voxel volume = 2.0 mm^3

    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[1:6, 2:10, 2:10] = 1     # Comp 1: 5*8*8 = 320 voxels (640 mm^3 = 0.64 mL)
    mask[7:10, 12:17, 12:17] = 1  # Comp 2: 3*5*5 = 75 voxels (150 mm^3 = 0.15 mL)
    mask[1:3, 18:20, 18:20] = 1   # Comp 3: 2*2*2 = 8 voxels (16 mm^3 = 0.016 mL)
    seg = _stage_segment(tmp_path / "in_islands", grid, mask)

    # 1. keep-largest
    out1 = tmp_path / "out_largest"
    r1 = run_segmentation_filter_islands_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "mode": "keep-largest",
            "connectivity": 26,
            "outputDir": str(out1),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out1),
        }
    )
    assert r1["keptComponentCount"] == 1
    assert r1["removedComponentCount"] == 2
    assert r1["keptVoxelCount"] == 320
    assert r1["removedVoxelCount"] == 83
    assert math.isclose(r1["keptVolumeMl"], 0.64, abs_tol=1e-6)
    assert math.isclose(r1["removedVolumeMl"], 0.166, abs_tol=1e-6)

    # 2. keep-top-k (k=2)
    out2 = tmp_path / "out_topk"
    r2 = run_segmentation_filter_islands_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "mode": "keep-top-k",
            "topK": 2,
            "connectivity": 26,
            "outputDir": str(out2),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out2),
        }
    )
    assert r2["keptComponentCount"] == 2
    assert r2["removedComponentCount"] == 1
    assert r2["keptVoxelCount"] == 395
    assert r2["removedVoxelCount"] == 8

    # 3. min-volume-mm3 (100 mm^3 -> keeps 640 and 150, removes 16)
    out3 = tmp_path / "out_minvol"
    r3 = run_segmentation_filter_islands_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "mode": "min-volume-mm3",
            "minVolumeMm3": 100.0,
            "outputDir": str(out3),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out3),
        }
    )
    assert r3["keptComponentCount"] == 2
    assert r3["removedComponentCount"] == 1
    assert r3["keptVoxelCount"] == 395

    # 4. 6 vs 26 connectivity on corner-touching blocks
    diag = np.zeros((nz, ny, nx), dtype=np.uint8)
    diag[2:4, 2:4, 2:4] = 1  # 8 voxels
    diag[4:6, 4:6, 4:6] = 1  # 8 voxels touching corner (3,3,3)-(4,4,4)
    seg_diag = _stage_segment(tmp_path / "in_diag", grid, diag)
    out_c6 = tmp_path / "out_c6"
    r_c6 = run_segmentation_filter_islands_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_diag,
            "mode": "keep-largest",
            "connectivity": 6,
            "outputDir": str(out_c6),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_c6),
        }
    )
    assert r_c6["keptComponentCount"] == 1 and r_c6["removedComponentCount"] == 1
    assert r_c6["keptVoxelCount"] == 8

    out_c26 = tmp_path / "out_c26"
    r_c26 = run_segmentation_filter_islands_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg_diag,
            "mode": "keep-largest",
            "connectivity": 26,
            "outputDir": str(out_c26),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_c26),
        }
    )
    assert r_c26["keptComponentCount"] == 1 and r_c26["removedComponentCount"] == 0
    assert r_c26["keptVoxelCount"] == 16

    # 5. Strict roiIjk preservation: Comp 3 outside ROI remains untouched
    out_roi = tmp_path / "out_island_roi"
    roi = [0, 18, 0, 18, 0, 12]
    r_roi = run_segmentation_filter_islands_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "mode": "keep-largest",
            "roiIjk": roi,
            "outputDir": str(out_roi),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_roi),
        }
    )
    mask_roi = _decode_staged_segment_result(out_roi, r_roi["updatedSegment"])
    # Comp 2 (inside ROI) was removed, Comp 1 kept, Comp 3 (outside ROI) untouched!
    assert np.count_nonzero(mask_roi[7:10, 12:17, 12:17]) == 0
    assert np.array_equal(mask_roi[1:3, 18:20, 18:20], mask[1:3, 18:20, 18:20])


# =============================================================================
# 3. Sparse Key-Slice Interpolation (segmentation.interpolate)
# =============================================================================


def test_interpolate_centroid_aligned_sdf_and_key_slice_preservation(
    tmp_path: pathlib.Path,
) -> None:
    """Verify shifted circles interpolate smoothly AND drawn key slices remain bit-for-bit untouched."""
    nx, ny, nz = 40, 40, 9
    grid = _make_grid(nx, ny, nz, spacing=(0.8, 0.8, 2.0))

    yy, xx = np.meshgrid(np.arange(ny), np.arange(nx), indexing="ij")
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    # Key slice z=1: circle centered at (12, 14), radius 5.0 voxels (4.0 mm)
    mask[1] = (((xx - 12.0) ** 2 + (yy - 14.0) ** 2) <= 5.0**2).astype(np.uint8)
    # Add an asymmetric notch on key slice z=1 to verify bit-for-bit preservation
    mask[1, 14, 17] = 0
    # Key slice z=5: shifted circle centered at (24, 22), radius 5.0 voxels (zero XY overlap with z=1!)
    mask[5] = (((xx - 24.0) ** 2 + (yy - 22.0) ** 2) <= 5.0**2).astype(np.uint8)

    seg = _stage_segment(tmp_path / "in_interp", grid, mask)
    out_dir = tmp_path / "out_interp"
    res = run_segmentation_interpolate_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "axis": "z",
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )

    assert res["axis"] == "z"
    assert res["keySlices"] == [1, 5]
    assert res["interpolatedSliceCount"] == 3
    assert res["addedVoxelCount"] > 0

    after = _decode_staged_segment_result(out_dir, res["updatedSegment"])
    # Key-Slice Preservation Invariant: bit-for-bit untouched!
    assert np.array_equal(after[1], mask[1])
    assert np.array_equal(after[5], mask[5])
    # Slices outside [1..5] remain empty
    assert np.count_nonzero(after[0]) == 0
    assert np.count_nonzero(after[6:]) == 0

    # Check intermediate slice z=3 (t=0.5): smooth circle near midpoint (18, 18) with similar area!
    ys3, xs3 = np.nonzero(after[3])
    assert xs3.size > 50
    cx3 = float(np.mean(xs3))
    cy3 = float(np.mean(ys3))
    assert abs(cx3 - 18.0) <= 0.6
    assert abs(cy3 - 18.0) <= 0.6
    area_k0 = int(np.count_nonzero(mask[1]))
    area_mid = int(xs3.size)
    assert abs(area_mid - area_k0) <= max(6, int(0.15 * area_k0))

    # Fail closed with < 2 key slices
    one_slice = np.zeros((nz, ny, nx), dtype=np.uint8)
    one_slice[2, 10:15, 10:15] = 1
    seg_one = _stage_segment(tmp_path / "in_one", grid, one_slice)
    with pytest.raises(P1OperatorError) as exc_info:
        run_segmentation_interpolate_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "targetSegment": seg_one,
                "axis": "z",
                "outputDir": str(tmp_path / "out_one"),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(tmp_path / "out_one"),
            }
        )
    assert exc_info.value.code == "INVALID_ARGUMENT"


# =============================================================================
# 4. Bounded Region Growing with Leak-Protection Fuse (segmentation.regionGrow)
# =============================================================================


def test_region_grow_connected_confidence_radius_clip_and_leak_fuse(
    tmp_path: pathlib.Path,
) -> None:
    """Verify connected-threshold, confidence-connected, maxRadiusMm envelope clip, and maxGrowthVoxels leak guard."""
    nx, ny, nz = 32, 32, 16
    spacing = (1.0, 1.0, 2.0)
    origin = (-15.0, -15.0, -16.0)
    grid = _make_grid(nx, ny, nz, spacing=spacing, origin=origin, dtype="int16")

    # Calibrated CT volume with slope=1, intercept=-1024 so raw = HU + 1024
    hu = np.full((nz, ny, nx), -500, dtype=np.int16)
    # Homogeneous 60 HU region covering central blob + long leaky channel along +X
    hu[4:12, 8:24, 8:30] = 60
    raw = (hu + 1024).astype(np.int16)
    vol_spec = _stage_volume(
        tmp_path / "vol", "ct", raw, grid, rescale_slope=1.0, rescale_intercept=-1024.0
    )

    empty_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    seg = _stage_segment(tmp_path / "in_rg", grid, empty_mask)

    # Seed at voxel (14, 16, 8) -> LPS (-1.0, 1.0, 0.0)
    seed_lps = [-1.0, 1.0, 0.0]

    # 1. Connected-threshold clipped strictly by maxRadiusMm=5.0 mm
    out1 = tmp_path / "out_rg_ct"
    r1 = run_segmentation_region_grow_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "volume": vol_spec,
            "targetSegment": seg,
            "seedsLPS": [seed_lps],
            "method": "connected-threshold",
            "lowerIntensity": 30.0,
            "upperIntensity": 90.0,
            "maxRadiusMm": 5.0,
            "maxGrowthVoxels": 5000,
            "outputDir": str(out1),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out1),
        }
    )
    m1 = _decode_staged_segment_result(out1, r1["updatedSegment"])
    assert r1["grownVoxelCount"] > 20
    gz, gy, gx = np.nonzero(m1)
    pts_x = origin[0] + gx * spacing[0]
    pts_y = origin[1] + gy * spacing[1]
    pts_z = origin[2] + gz * spacing[2]
    dists = np.sqrt((pts_x - seed_lps[0]) ** 2 + (pts_y - seed_lps[1]) ** 2 + (pts_z - seed_lps[2]) ** 2)
    assert float(np.max(dists)) <= 5.0 + 1e-6
    # Channel far out at x=26 (12 mm away) MUST NOT be included!
    assert m1[8, 16, 26] == 0

    # 2. Confidence-connected within maxRadiusMm=4.5 mm
    out2 = tmp_path / "out_rg_conf"
    r2 = run_segmentation_region_grow_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "volume": vol_spec,
            "targetSegment": seg,
            "seedsLPS": [seed_lps],
            "method": "confidence-connected",
            "multiplier": 2.5,
            "iterations": 3,
            "initialNeighborhoodRadius": 1,
            "maxRadiusMm": 4.5,
            "maxGrowthVoxels": 5000,
            "outputDir": str(out2),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out2),
        }
    )
    m2 = _decode_staged_segment_result(out2, r2["updatedSegment"])
    assert r2["grownVoxelCount"] > 10
    assert m2[8, 16, 14] == 1

    # 3. Leak-protection fuse trip: maxGrowthVoxels=15 -> LIMIT_EXCEEDED / LEAK_GUARD_TRIGGERED & zero staged files!
    out_leak = tmp_path / "out_rg_leak"
    with pytest.raises(P1OperatorError) as exc_leak:
        run_segmentation_region_grow_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "volume": vol_spec,
                "targetSegment": seg,
                "seedsLPS": [seed_lps],
                "method": "connected-threshold",
                "lowerIntensity": 30.0,
                "upperIntensity": 90.0,
                "maxRadiusMm": 10.0,
                "maxGrowthVoxels": 15,
                "outputDir": str(out_leak),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_leak),
            }
        )
    assert exc_leak.value.code == "LIMIT_EXCEEDED"
    assert exc_leak.value.details is not None
    assert exc_leak.value.details.get("reason") == "LEAK_GUARD_TRIGGERED"
    assert not out_leak.exists() or list(out_leak.iterdir()) == []

    # 4. Out-of-ROI seed rejected cleanly
    with pytest.raises(P1OperatorError) as exc_roi:
        run_segmentation_region_grow_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "volume": vol_spec,
                "targetSegment": seg,
                "seedsLPS": [seed_lps],
                "method": "connected-threshold",
                "lowerIntensity": 30.0,
                "upperIntensity": 90.0,
                "maxRadiusMm": 5.0,
                "maxGrowthVoxels": 5000,
                "roiIjk": [0, 8, 0, 8, 0, 8],
                "outputDir": str(tmp_path / "out_rg_roi"),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(tmp_path / "out_rg_roi"),
            }
        )
    assert exc_roi.value.code == "PERMISSION_DENIED"


# =============================================================================
# 5. Rigid & Affine Registration (spatial.register)
# =============================================================================


def _synth_registration_field(px: np.ndarray, py: np.ndarray, pz: np.ndarray) -> np.ndarray:
    return (
        50.0 * np.sin(px * 0.19 + 0.3) * np.cos(py * 0.17 - 0.2) * np.cos(pz * 0.15 + 0.5)
        + 100.0 * np.exp(-((px - 3.0) ** 2 / 35.0 + (py + 2.0) ** 2 / 25.0 + (pz - 1.0) ** 2 / 40.0))
        + 80.0 * np.exp(-((px + 5.0) ** 2 / 20.0 + (py - 5.0) ** 2 / 30.0 + (pz + 4.0) ** 2 / 25.0))
    ).astype(np.float32)


def test_spatial_register_rigid_and_affine_accuracy_and_interop(
    tmp_path: pathlib.Path,
) -> None:
    """Recover known 3D rigid and affine transforms within <= 1e-2 mm landmark error and <= 1e-6 inverse error."""
    fnx, fny, fnz = 40, 40, 32
    f_grid = _make_grid(
        fnx, fny, fnz, spacing=(1.0, 1.0, 1.5), origin=(-20.0, -20.0, -24.0),
        frame_id="frame-fixed", dtype="float32",
    )
    fz, fy, fx = np.meshgrid(np.arange(fnz), np.arange(fny), np.arange(fnx), indexing="ij")
    fpx = fx * 1.0 - 20.0
    fpy = fy * 1.0 - 20.0
    fpz = fz * 1.5 - 24.0
    fixed_arr = _synth_registration_field(fpx, fpy, fpz)
    fixed_spec = _stage_volume(tmp_path / "reg_in", "fixed", fixed_arr, f_grid)

    mnx, mny, mnz = 52, 52, 40
    m_grid = _make_grid(
        mnx, mny, mnz, spacing=(1.0, 1.0, 1.5), origin=(-26.0, -26.0, -30.0),
        frame_id="frame-moving", dtype="float32",
    )
    mz, my, mx = np.meshgrid(np.arange(mnz), np.arange(mny), np.arange(mnx), indexing="ij")
    mpx = mx * 1.0 - 26.0
    mpy = my * 1.0 - 26.0
    mpz = mz * 1.5 - 30.0
    m_pts = np.stack([mpx, mpy, mpz], axis=-1)

    landmarks = np.array(
        [
            [0.0, 0.0, 0.0, 1.0],
            [5.0, 5.0, 5.0, 1.0],
            [-5.0, 4.0, -3.0, 1.0],
            [8.0, -6.0, 4.0, 1.0],
            [-7.0, -5.0, 6.0, 1.0],
        ],
        dtype=np.float64,
    )

    # A. Rigid registration (known 3D rotation + translation)
    true_rigid = sitk.Euler3DTransform()
    true_rigid.SetCenter((0.0, 0.0, 0.0))
    true_rigid.SetRotation(0.05, -0.04, 0.07)
    true_rigid.SetTranslation((3.2, -2.4, 1.8))
    inv_rigid = true_rigid.GetInverse()
    A_rinv = np.array(inv_rigid.GetMatrix(), dtype=np.float64).reshape(3, 3)
    t_rinv = np.array(inv_rigid.GetTranslation(), dtype=np.float64)
    r_pts_f = m_pts @ A_rinv.T + t_rinv
    moving_rigid_arr = _synth_registration_field(r_pts_f[..., 0], r_pts_f[..., 1], r_pts_f[..., 2])
    moving_rigid_spec = _stage_volume(tmp_path / "reg_in", "moving_rigid", moving_rigid_arr, m_grid)

    res_rigid = run_spatial_register_operation(
        {
            "schemaVersion": 1,
            "fixedVolume": fixed_spec,
            "movingVolume": moving_rigid_spec,
            "transformType": "rigid",
            "allowedInputRoot": str(tmp_path),
        }
    )
    assert res_rigid["transformType"] == "rigid"
    assert res_rigid["metric"] == "mattes-mutual-information"
    assert res_rigid["finalMetricValue"] < res_rigid["initialMetricValue"]
    assert res_rigid["inverseRoundTripMaxErrorMm"] <= 1e-6
    assert not contains_local_filesystem_path(res_rigid["optimizerStopCondition"])

    M_f2m = np.array(res_rigid["fixedToMovingLPS"], dtype=np.float64).reshape(4, 4)
    M_m2f = np.array(res_rigid["movingToFixedLPS"], dtype=np.float64).reshape(4, 4)
    assert float(np.max(np.abs(M_f2m @ M_m2f - np.eye(4)))) <= 1e-6

    M_true_rigid = np.eye(4, dtype=np.float64)
    M_true_rigid[:3, :3] = np.array(true_rigid.GetMatrix(), dtype=np.float64).reshape(3, 3)
    M_true_rigid[:3, 3] = np.array(true_rigid.GetTranslation(), dtype=np.float64)
    rigid_errs = [float(np.linalg.norm((M_f2m @ lm)[:3] - (M_true_rigid @ lm)[:3])) for lm in landmarks]
    assert max(rigid_errs) <= 1e-2

    # Interop directly with spatial.transformPoint using movingToFixedLPS
    moving_pt = (M_true_rigid @ landmarks[1])[:3].tolist()
    tp_res = run_spatial_transform_point_operation(
        {
            "schemaVersion": 1,
            "points": [moving_pt],
            "sourceFrameId": "frame-moving",
            "targetFrameId": "frame-fixed",
            "direction": "source-to-target",
            "transforms": [{"kind": "affine4x4", "matrix": res_rigid["movingToFixedLPS"]}],
        }
    )
    assert tp_res["inverseVerified"] is True
    recovered_fixed_pt = np.array(tp_res["transformedPoints"][0], dtype=np.float64)
    assert float(np.linalg.norm(recovered_fixed_pt - landmarks[1][:3])) <= 1e-2

    # Interop directly with spatial.resample using movingToFixedLPS
    out_resamp = tmp_path / "out_resamp"
    resamp_res = run_spatial_resample_operation(
        {
            "schemaVersion": 1,
            "sourceKind": "volume",
            "sourceGrid": m_grid,
            "targetGrid": f_grid,
            "transform": {
                "direction": "source-to-target",
                "transforms": [{"kind": "affine4x4", "matrix": res_rigid["movingToFixedLPS"]}],
            },
            "interpolation": "linear",
            "outsideValue": 0.0,
            "volume": {
                "volumeBinaryPath": moving_rigid_spec["volumePath"],
                "regularGrid": m_grid,
            },
            "outputDir": str(out_resamp),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_resamp),
        }
    )
    resamp_arr = np.fromfile(
        out_resamp / resamp_res["stagedVolumeFileName"], dtype="<f4"
    ).reshape((fnz, fny, fnx))
    # Interior crop should closely match fixed_arr after registration + resampling
    interior_diff = np.abs(resamp_arr[6:-6, 6:-6, 6:-6] - fixed_arr[6:-6, 6:-6, 6:-6])
    assert float(np.mean(interior_diff)) < 1.0

    # B. Affine registration (scale + shear + rotation + translation)
    true_aff = sitk.AffineTransform(3)
    true_aff.SetMatrix((1.03, 0.02, -0.01, -0.015, 0.98, 0.02, 0.01, -0.01, 1.02))
    true_aff.SetTranslation((2.5, -1.7, 1.3))
    inv_aff = true_aff.GetInverse()
    A_ainv = np.array(inv_aff.GetMatrix(), dtype=np.float64).reshape(3, 3)
    t_ainv = np.array(inv_aff.GetTranslation(), dtype=np.float64)
    a_pts_f = m_pts @ A_ainv.T + t_ainv
    moving_aff_arr = _synth_registration_field(a_pts_f[..., 0], a_pts_f[..., 1], a_pts_f[..., 2])
    moving_aff_spec = _stage_volume(tmp_path / "reg_in", "moving_aff", moving_aff_arr, m_grid)

    res_aff = run_spatial_register_operation(
        {
            "schemaVersion": 1,
            "fixedVolume": fixed_spec,
            "movingVolume": moving_aff_spec,
            "transformType": "affine",
            "allowedInputRoot": str(tmp_path),
        }
    )
    assert res_aff["transformType"] == "affine"
    assert res_aff["inverseRoundTripMaxErrorMm"] <= 1e-6
    M_aff = np.array(res_aff["fixedToMovingLPS"], dtype=np.float64).reshape(4, 4)
    M_aff_inv = np.array(res_aff["movingToFixedLPS"], dtype=np.float64).reshape(4, 4)
    assert float(np.max(np.abs(M_aff @ M_aff_inv - np.eye(4)))) <= 1e-6

    M_true_aff = np.eye(4, dtype=np.float64)
    M_true_aff[:3, :3] = np.array(true_aff.GetMatrix(), dtype=np.float64).reshape(3, 3)
    M_true_aff[:3, 3] = np.array(true_aff.GetTranslation(), dtype=np.float64)
    aff_errs = [float(np.linalg.norm((M_aff @ lm)[:3] - (M_true_aff @ lm)[:3])) for lm in landmarks]
    assert max(aff_errs) <= 1e-2


# =============================================================================
# 6. DICOM SEG LABELMAP & Explicit-Threshold FRACTIONAL Import
# =============================================================================


def _make_target_ct_for_seg(nx: int = 16, ny: int = 14, nz: int = 5) -> dict[str, Any]:
    for_uid = "1.2.826.0.1.3680043.8.498.91005"
    grid = _make_grid(
        nx, ny, nz,
        spacing=(0.8, 0.9, 1.5),
        origin=(-100.0, -110.0, -200.0),
        frame_id=f"dicom-for:{for_uid}",
    )
    grid["spatial"]["dicomFrameOfReferenceUID"] = for_uid
    slices = [
        {
            "zIndex": z,
            "sopInstanceUid": f"1.2.826.0.1.3680043.8.498.91010.{z + 1}",
            "instanceNumber": z + 1,
            "imagePositionPatient": [-100.0, -110.0, -200.0 + z * 1.5],
        }
        for z in range(nz)
    ]
    return {
        "studyInstanceUid": "1.2.826.0.1.3680043.8.498.91001",
        "seriesInstanceUid": "1.2.826.0.1.3680043.8.498.91002",
        "frameOfReferenceUid": for_uid,
        "regularGrid": grid,
        "slices": slices,
    }


def _write_seg_file(
    out_path: pathlib.Path,
    *,
    target_ct: dict[str, Any],
    segments: list[dict[str, Any]],
    frames: list[dict[str, Any]],
    seg_type: str,
    max_fractional_value: int = 255,
) -> pathlib.Path:
    nx, ny, _nz = target_ct["regularGrid"]["dimensionsXYZ"]
    v2w = target_ct["regularGrid"]["voxelToWorld"]
    dx, dy = float(v2w[0]), float(v2w[5])

    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
    fm.MediaStorageSOPInstanceUID = UID("1.2.826.0.1.3680043.8.498.91004")
    fm.TransferSyntaxUID = UID(str(ExplicitVRLittleEndian))
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")

    ds = FileDataset("", {}, file_meta=fm, preamble=b"\0" * 128)
    ds.Modality = "SEG"
    ds.SOPClassUID = UID(str(SegmentationStorage))
    ds.SOPInstanceUID = UID("1.2.826.0.1.3680043.8.498.91004")
    ds.StudyInstanceUID = UID(target_ct["studyInstanceUid"])
    ds.SeriesInstanceUID = UID("1.2.826.0.1.3680043.8.498.91003")
    ds.FrameOfReferenceUID = UID(target_ct["frameOfReferenceUid"])
    ds.SegmentationType = seg_type
    if seg_type == "FRACTIONAL":
        ds.SegmentationFractionalType = "PROBABILITY"
        ds.MaximumFractionalValue = int(max_fractional_value)
    ds.Rows = ny
    ds.Columns = nx
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 8
    ds.BitsStored = 8
    ds.HighBit = 7
    ds.PixelRepresentation = 0
    ds.NumberOfFrames = len(frames)

    seg_items = []
    for s in segments:
        item = Dataset()
        item.SegmentNumber = int(s["number"])
        item.SegmentLabel = str(s["label"])
        item.SegmentAlgorithmType = "MANUAL"
        seg_items.append(item)
    ds.SegmentSequence = Sequence(seg_items)

    shared = Dataset()
    po = Dataset()
    po.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    shared.PlaneOrientationSequence = Sequence([po])
    pm = Dataset()
    pm.PixelSpacing = [dy, dx]
    shared.PixelMeasuresSequence = Sequence([pm])
    ds.SharedFunctionalGroupsSequence = Sequence([shared])

    fg_items = []
    planes: list[np.ndarray] = []
    for f in frames:
        fg = Dataset()
        if "segmentNumber" in f and f["segmentNumber"] is not None:
            si = Dataset()
            si.ReferencedSegmentNumber = int(f["segmentNumber"])
            fg.SegmentIdentificationSequence = Sequence([si])
        pp = Dataset()
        pp.ImagePositionPatient = [float(v) for v in f["ipp"]]
        fg.PlanePositionSequence = Sequence([pp])
        src = Dataset()
        src.ReferencedSOPClassUID = UID(str(CTImageStorage))
        src.ReferencedSOPInstanceUID = UID(f["refSop"])
        deriv = Dataset()
        deriv.SourceImageSequence = Sequence([src])
        fg.DerivationImageSequence = Sequence([deriv])
        fg_items.append(fg)
        planes.append(np.asarray(f["plane"], dtype=np.uint8))

    ds.PerFrameFunctionalGroupsSequence = Sequence(fg_items)
    raw = np.stack(planes, axis=0).tobytes(order="C")
    if len(raw) % 2 == 1:
        raw += b"\x00"
    ds.PixelData = raw
    out_path.parent.mkdir(parents=True, exist_ok=True)
    pydicom.dcmwrite(out_path, ds, enforce_file_format=True)
    return out_path


def test_dicom_seg_labelmap_and_fractional_import(tmp_path: pathlib.Path) -> None:
    """Verify LABELMAP multi-label extraction and FRACTIONAL explicit-threshold import & fail-closed guard."""
    target_ct = _make_target_ct_for_seg(nx=16, ny=14, nz=5)
    s0, s2, s4 = target_ct["slices"][0], target_ct["slices"][2], target_ct["slices"][4]

    # A. LABELMAP SEG with 3 labels on shuffled sparse slices (z=4 then z=0)
    plane_z0 = np.zeros((14, 16), dtype=np.uint8)
    plane_z0[2:6, 2:6] = 1
    plane_z0[6:10, 8:12] = 2
    plane_z4 = np.zeros((14, 16), dtype=np.uint8)
    plane_z4[3:5, 3:5] = 1
    plane_z4[8:12, 2:5] = 3

    labelmap_path = _write_seg_file(
        tmp_path / "labelmap.dcm",
        target_ct=target_ct,
        segments=[
            {"number": 1, "label": "Liver"},
            {"number": 2, "label": "Tumor"},
            {"number": 3, "label": "Vessel"},
        ],
        frames=[
            {"refSop": s4["sopInstanceUid"], "ipp": s4["imagePositionPatient"], "plane": plane_z4},
            {"refSop": s0["sopInstanceUid"], "ipp": s0["imagePositionPatient"], "plane": plane_z0},
        ],
        seg_type="LABELMAP",
    )
    out_lm = tmp_path / "out_lm"
    res_lm = import_binary_seg_for_ct(
        labelmap_path, out_lm, target_ct=target_ct, allowed_root=tmp_path
    )
    assert res_lm["sourceSeg"]["segmentationType"] == "BINARY"
    assert res_lm["sourceSeg"]["sourceSegmentationType"] == "LABELMAP"
    assert res_lm["segmentCount"] == 3
    by_num = {s["segmentNumber"]: s for s in res_lm["segments"]}
    assert by_num[1]["voxelCount"] == 16 + 4
    assert by_num[2]["voxelCount"] == 16
    assert by_num[3]["voxelCount"] == 12
    # Check exact slice alignment for segment 1
    m_s1 = _decode_staged_segment_result(out_lm, by_num[1])
    assert np.array_equal(m_s1[0], (plane_z0 == 1).astype(np.uint8))
    assert np.array_equal(m_s1[4], (plane_z4 == 1).astype(np.uint8))
    assert np.count_nonzero(m_s1[2]) == 0

    # B. FRACTIONAL SEG without threshold -> fails closed with INVALID_ARGUMENT!
    frac_plane = np.zeros((14, 16), dtype=np.uint8)
    frac_plane[2:4, 2:6] = 100   # 100/255 = 0.392 (< 0.5)
    frac_plane[4:6, 2:6] = 128   # 128/255 = 0.502 (>= 0.5, < 0.8)
    frac_plane[6:8, 2:6] = 230   # 230/255 = 0.902 (>= 0.8)
    frac_path = _write_seg_file(
        tmp_path / "fractional.dcm",
        target_ct=target_ct,
        segments=[{"number": 1, "label": "ProbTumor"}],
        frames=[
            {"segmentNumber": 1, "refSop": s2["sopInstanceUid"], "ipp": s2["imagePositionPatient"], "plane": frac_plane}
        ],
        seg_type="FRACTIONAL",
        max_fractional_value=255,
    )

    with pytest.raises(DicomDecodeError) as exc_missing:
        import_binary_seg_for_ct(
            frac_path, tmp_path / "out_frac_fail", target_ct=target_ct, allowed_root=tmp_path
        )
    assert exc_missing.value.code == "INVALID_ARGUMENT"

    # C. FRACTIONAL SEG with explicit fractionalThreshold=0.5 -> >= 128 (16 voxels)
    out_f50 = tmp_path / "out_f50"
    res_f50 = import_binary_seg_for_ct(
        frac_path,
        out_f50,
        target_ct=target_ct,
        allowed_root=tmp_path,
        fractional_threshold=0.5,
    )
    assert res_f50["sourceSeg"]["segmentationType"] == "BINARY"
    assert res_f50["sourceSeg"]["sourceSegmentationType"] == "FRACTIONAL"
    assert res_f50["sourceSeg"]["fractionalThreshold"] == 0.5
    assert res_f50["sourceSeg"]["maximumFractionalValue"] == 255
    assert res_f50["segments"][0]["voxelCount"] == 16

    # D. FRACTIONAL SEG with explicit fractionalThreshold=0.8 -> >= 204 (8 voxels)
    out_f80 = tmp_path / "out_f80"
    res_f80 = import_binary_seg_for_ct(
        frac_path,
        out_f80,
        target_ct=target_ct,
        allowed_root=tmp_path,
        fractional_threshold=0.8,
    )
    assert res_f80["segments"][0]["voxelCount"] == 8
    assert res_f80["sourceSeg"]["fractionalThreshold"] == 0.8


# =============================================================================
# 7. Vascular Territory Partitioning & Ridge Centerline (vascular.territory)
# =============================================================================


def test_vascular_territory_conservation_and_ridge_centerline(
    tmp_path: pathlib.Path,
) -> None:
    """Verify exact organ volume conservation, physical-mm Voronoi partitioning, and ridge centerline."""
    nx, ny, nz = 24, 20, 12
    spacing = (1.0, 1.0, 2.0)
    origin = (0.0, 0.0, 0.0)
    grid = _make_grid(nx, ny, nz, spacing=spacing, origin=origin)

    # Organ: x in [4..20), y in [4..16), z in [2..10) -> 16 * 12 * 8 = 1536 voxels
    organ = np.zeros((nz, ny, nx), dtype=np.uint8)
    organ[2:10, 4:16, 4:20] = 1

    # Vessel A: thick tube along x=6, y in [5..15), z in [4..8) (radius ~1-2)
    vessel_a = np.zeros((nz, ny, nx), dtype=np.uint8)
    vessel_a[4:8, 5:15, 5:8] = 1

    # Vessel B: branch on right side x=17, y in [5..15), z in [4..8)
    vessel_b = np.zeros((nz, ny, nx), dtype=np.uint8)
    vessel_b[4:8, 5:15, 16:19] = 1

    seg_organ = _stage_segment(tmp_path / "in_vasc", grid, organ, segment_id="seg-1-liver", segment_number=1, label="Liver")
    seg_va = _stage_segment(tmp_path / "in_vasc", grid, vessel_a, segment_id="seg-2-left-portal", segment_number=2, label="LeftPortal")
    seg_vb = _stage_segment(tmp_path / "in_vasc", grid, vessel_b, segment_id="seg-3-right-portal", segment_number=3, label="RightPortal")

    # Endpoints along the medial axis of Vessel A: (6, 5, 5.5 -> z=5 -> 10.0 mm) to (6, 14, 10.0 mm)
    start_lps = [6.0, 5.0, 10.0]
    end_lps = [6.0, 14.0, 10.0]

    out_dir = tmp_path / "out_vasc"
    res = run_vascular_territory_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "organSegment": seg_organ,
            "vesselSegments": [seg_va, seg_vb],
            "computeCenterline": True,
            "centerlineSegmentId": "seg-2-left-portal",
            "centerlineEndpointsLPS": [start_lps, end_lps],
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )

    # Exact Volume Conservation Invariant!
    organ_voxels = int(np.count_nonzero(organ))
    assert res["organVoxelCount"] == organ_voxels
    assert res["conserved"] is True
    territories = res["territories"]
    assert len(territories) == 2
    assert sum(t["voxelCount"] for t in territories) == organ_voxels

    m_t0 = _decode_staged_segment_result(out_dir, territories[0]["stagedSegment"])
    m_t1 = _decode_staged_segment_result(out_dir, territories[1]["stagedSegment"])
    # Pairwise disjoint & exact union equals organ!
    assert int(np.count_nonzero((m_t0 > 0) & (m_t1 > 0))) == 0
    assert np.array_equal((m_t0 > 0) | (m_t1 > 0), organ > 0)
    # Left side x=4..11 belongs to LeftPortal (tie at x=11..12 breaks deterministically toward index 0)
    assert m_t0[5, 10, 6] == 1 and m_t1[5, 10, 17] == 1

    # Ridge centerline checks
    cl = res["centerline"]
    assert cl is not None
    assert cl["pointCount"] >= 2
    assert cl["polylineLPS"][0] == start_lps
    assert cl["polylineLPS"][-1] == end_lps
    # Straight medial axis from y=5 to y=14 (spacing_y=1.0 mm) => exact arc length 9.0 mm!
    assert abs(cl["arcLengthMm"] - 9.0) <= 1.0
    # Every centerline point stays along medial interior x=6 (not hugging wall x=5 or x=7)!
    xs_cl = [pt[0] for pt in cl["polylineLPS"]]
    assert all(abs(x - 6.0) <= 0.01 for x in xs_cl)


def test_protocol_dispatch_supports_all_p1_operations(tmp_path: pathlib.Path) -> None:
    """Smoke check stdio JSONL protocol dispatch for P1 operations returns clean structured responses."""
    grid = _make_grid(8, 8, 4)
    mask = np.zeros((4, 8, 8), dtype=np.uint8)
    mask[1:3, 2:6, 2:6] = 1
    seg = _stage_segment(tmp_path / "in_proto", grid, mask)
    out_dir = tmp_path / "out_proto"
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "p1-proto-1",
            "type": "operation",
            "operation": "segmentation.morphology",
            "payload": {
                "schemaVersion": 1,
                "regularGrid": grid,
                "targetSegment": seg,
                "operation": "fillHoles",
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["operation"] == "segmentation.morphology"


# =============================================================================
# Round-1 Review Regression Tests (HV-2, HV-3, HV-4, HV-5, HV-6)
# =============================================================================


def test_roi_polygon_oblique_grid_matches_annotation_and_rejects_malformed(
    tmp_path: pathlib.Path,
) -> None:
    """HV-2: roiPolygon on an oblique/tilted grid uses validated Gram-Schmidt basis matching annotation.py."""
    theta = math.radians(28.0)
    phi = math.radians(17.0)
    rz = np.array(
        [
            [math.cos(theta), -math.sin(theta), 0.0],
            [math.sin(theta), math.cos(theta), 0.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    rx = np.array(
        [
            [1.0, 0.0, 0.0],
            [0.0, math.cos(phi), -math.sin(phi)],
            [0.0, math.sin(phi), math.cos(phi)],
        ],
        dtype=np.float64,
    )
    rot = rz @ rx
    spacing = np.array([1.0, 1.0, 2.0], dtype=np.float64)
    v2w = np.eye(4, dtype=np.float64)
    v2w[:3, :3] = rot * spacing[None, :]
    v2w[:3, 3] = np.array([-10.0, 5.0, -4.0], dtype=np.float64)

    nx, ny, nz = 14, 14, 6
    grid = {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "frame-oblique-poly",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [float(v) for v in v2w.reshape(16)],
        "dtype": "uint8",
        "storageOrder": "x-fastest",
    }
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[2, 5:9, 5:9] = 1
    seg = _stage_segment(tmp_path / "in_oblique", grid, mask)

    # Polygon on tilted plane whose normal is tilted 12 deg away from grid k-axis (so step_u is NOT orthogonal to normal!)
    tilt = math.radians(12.0)
    normal = rot @ np.array([math.sin(tilt), 0.0, math.cos(tilt)], dtype=np.float64)
    normal = normal / float(np.linalg.norm(normal))
    plane_origin = (v2w @ np.array([6.0, 6.0, 2.0, 1.0]))[:3]
    corners_ijk = [(3.0, 3.0, 2.0), (10.0, 3.0, 2.0), (10.0, 10.0, 2.0), (3.0, 10.0, 2.0)]
    poly_lps = [(v2w @ np.array([x, y, z, 1.0]))[:3].tolist() for (x, y, z) in corners_ijk]
    roi_polygon = {
        "plane": "axial",
        "sliceRange": [1, 4],
        "planeOriginLPS": plane_origin.tolist(),
        "normalLPS": normal.tolist(),
        "polygonLPS": poly_lps,
    }

    out_dir = tmp_path / "out_oblique"
    res = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "operation": "dilate",
            "radiusMm": 3.0,
            "roiPolygon": roi_polygon,
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )
    after = _decode_staged_segment_result(out_dir, res["updatedSegment"])
    changed_z, changed_y, changed_x = np.nonzero(after != mask)
    assert changed_x.size > 0
    # Must have ZERO changed voxels outside annotation.py's canonical count_voxels_outside_roi_polygon!
    oob = count_voxels_outside_roi_polygon(
        v2w=v2w,
        cx=changed_x,
        cy=changed_y,
        cz=changed_z,
        roi_polygon=roi_polygon,
    )
    assert oob == 0

    # Malformed plane, zero-norm normalLPS, and inverted sliceRange MUST fail closed with INVALID_ARGUMENT
    for bad_poly in [
        {**roi_polygon, "plane": "oblique"},
        {**roi_polygon, "normalLPS": [0.0, 0.0, 0.0]},
        {**roi_polygon, "sliceRange": [4, 2]},
    ]:
        with pytest.raises(P1OperatorError) as exc_bad:
            run_segmentation_morphology_operation(
                {
                    "schemaVersion": 1,
                    "regularGrid": grid,
                    "targetSegment": seg,
                    "operation": "dilate",
                    "radiusMm": 1.0,
                    "roiPolygon": bad_poly,
                    "outputDir": str(tmp_path / "out_bad_poly"),
                    "allowedInputRoot": str(tmp_path),
                    "allowedOutputRoot": str(tmp_path / "out_bad_poly"),
                }
            )
        assert exc_bad.value.code == "INVALID_ARGUMENT"


def test_region_grow_confidence_connected_no_sentinel_poisoning_on_anisotropic_ct(
    tmp_path: pathlib.Path,
) -> None:
    """HV-3 / Spec #1: confidence-connected on anisotropic (0.7, 0.7, 2.5) mm CT with maxRadiusMm=2.0 mm must NOT flood -500 HU background."""
    nx, ny, nz = 20, 20, 7
    spacing = (0.7, 0.7, 2.5)
    origin = (0.0, 0.0, 0.0)
    grid = _make_grid(nx, ny, nz, spacing=spacing, origin=origin, dtype="int16")

    # Background = -500 HU everywhere; small bright lesion (+60 HU with slight realistic noise) on z=3, x=9..12, y=9..12
    vol = np.full((nz, ny, nx), -500, dtype=np.int16)
    vol[3, 9:12, 9:12] = np.array(
        [[58, 60, 62], [59, 61, 60], [62, 59, 61]], dtype=np.int16
    )
    vol_spec = _stage_volume(tmp_path / "in_aniso_cc", "ct", vol, grid)
    seg = _stage_segment(tmp_path / "in_aniso_cc", grid, np.zeros((nz, ny, nx), dtype=np.uint8))

    # Seed at voxel (10, 10, 3); maxRadiusMm=2.0 mm excludes z=2 and z=4 (distance 2.5 mm > 2.0 mm)!
    # With initialNeighborhoodRadius=1, z±1 falls outside allowed_crop; sentinel MUST NOT poison initial stats!
    seed_lps = [10 * spacing[0], 10 * spacing[1], 3 * spacing[2]]
    out_dir = tmp_path / "out_aniso_cc"
    res = run_segmentation_region_grow_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "volume": vol_spec,
            "targetSegment": seg,
            "seedsLPS": [seed_lps],
            "method": "confidence-connected",
            "multiplier": 2.5,
            "iterations": 3,
            "initialNeighborhoodRadius": 1,
            "maxRadiusMm": 2.0,
            "maxGrowthVoxels": 500,
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )
    grown = _decode_staged_segment_result(out_dir, res["updatedSegment"])
    assert res["grownVoxelCount"] == 9
    assert int(np.count_nonzero((grown > 0) & (vol < 0))) == 0
    assert np.all(grown[3, 9:12, 9:12] == 1)

    # Seed whose snapped voxel center lies farther than maxRadiusMm from seedLPS must fail closed explicitly!
    far_seed_lps = [10 * spacing[0], 10 * spacing[1], 3 * spacing[2] + 1.1]
    with pytest.raises(P1OperatorError) as exc_seed:
        run_segmentation_region_grow_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "volume": vol_spec,
                "targetSegment": seg,
                "seedsLPS": [far_seed_lps],
                "method": "confidence-connected",
                "multiplier": 2.5,
                "iterations": 2,
                "initialNeighborhoodRadius": 1,
                "maxRadiusMm": 0.5,
                "maxGrowthVoxels": 100,
                "outputDir": str(tmp_path / "out_far_seed"),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(tmp_path / "out_far_seed"),
            }
        )
    assert exc_seed.value.code == "INVALID_ARGUMENT"
    assert exc_seed.value.details is not None
    assert exc_seed.value.details.get("reason") == "SEED_OUTSIDE_MAX_RADIUS_ENVELOPE"


def test_morphology_close_tight_bbox_and_memory_budget_guard(
    tmp_path: pathlib.Path,
) -> None:
    """HV-4: morphology close crops to tight foreground bbox, stays extensive at FOV boundary, and enforces pre-alloc memory budget."""
    grid = _make_grid(20, 20, 12, spacing=(0.5, 0.5, 0.5))
    mask = np.zeros((12, 20, 20), dtype=np.uint8)
    mask[0:3, 0:5, 0:5] = 1
    # 1-voxel interior gap inside the FOV-boundary-touching block (closed cleanly by r=1.0 mm while z=0/y=0/x=0 stay extensive!)
    mask[1, 2, 2] = 0
    seg = _stage_segment(tmp_path / "in_close_b", grid, mask)

    out_ok = tmp_path / "out_close_ok"
    res = run_segmentation_morphology_operation(
        {
            "schemaVersion": 1,
            "regularGrid": grid,
            "targetSegment": seg,
            "operation": "close",
            "radiusMm": 1.0,
            "outputDir": str(out_ok),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_ok),
        }
    )
    closed = _decode_staged_segment_result(out_ok, res["updatedSegment"])
    assert np.all(closed[mask > 0] == 1)
    assert closed[1, 2, 2] == 1

    # Huge radiusMm=250 on 0.5 mm spacing with tight budget MUST fail closed BEFORE allocating!
    out_oom = tmp_path / "out_close_oom"
    with pytest.raises(P1OperatorError) as exc_mem:
        run_segmentation_morphology_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "targetSegment": seg,
                "operation": "close",
                "radiusMm": 250.0,
                "limits": {
                    "maxMemoryBytes": 64 * 1024 * 1024,
                    "reservedInteractiveBytes": 16 * 1024 * 1024,
                },
                "outputDir": str(out_oom),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_oom),
            }
        )
    assert exc_mem.value.code == "LIMIT_EXCEEDED"
    assert exc_mem.value.details is not None
    assert exc_mem.value.details.get("reason") == "RESOURCE_BUDGET_EXCEEDED"


def test_dicom_seg_16bit_fractional_mandatory_max_value_and_allocation_cap(
    tmp_path: pathlib.Path,
) -> None:
    """HV-5 / Spec #2: 16-bit FRACTIONAL SEG requires MaximumFractionalValue, rejects values > max, and counts 2 bytes/pixel in budget."""
    target_ct = _make_target_ct_for_seg(nx=16, ny=14, nz=5)
    s2 = target_ct["slices"][2]

    def _write_16bit_frac(
        out_path: pathlib.Path,
        plane_u16: np.ndarray,
        max_frac: int | None,
    ) -> pathlib.Path:
        p = _write_seg_file(
            out_path,
            target_ct=target_ct,
            segments=[{"number": 1, "label": "Frac16"}],
            frames=[
                {
                    "segmentNumber": 1,
                    "refSop": s2["sopInstanceUid"],
                    "ipp": s2["imagePositionPatient"],
                    "plane": np.zeros((14, 16), dtype=np.uint8),
                }
            ],
            seg_type="FRACTIONAL",
            max_fractional_value=1000,
        )
        ds = pydicom.dcmread(p)
        ds.BitsAllocated = 16
        ds.BitsStored = 16
        ds.HighBit = 15
        ds.PixelRepresentation = 0
        if max_frac is None:
            del ds.MaximumFractionalValue
        else:
            ds.MaximumFractionalValue = int(max_frac)
        ds.PixelData = np.asarray(plane_u16, dtype="<u2")[np.newaxis, :, :].tobytes(order="C")
        pydicom.dcmwrite(p, ds, enforce_file_format=True)
        return p

    plane_ok = np.zeros((14, 16), dtype=np.uint16)
    plane_ok[2:4, 2:6] = 400
    plane_ok[4:6, 2:6] = 600

    # 1. Missing MaximumFractionalValue -> INVALID_ARGUMENT (never silently default to 255!)
    p_missing = _write_16bit_frac(tmp_path / "frac16_missing.dcm", plane_ok, max_frac=None)
    with pytest.raises(DicomDecodeError) as exc_miss:
        import_binary_seg_for_ct(
            p_missing,
            tmp_path / "out_f16_miss",
            target_ct=target_ct,
            allowed_root=tmp_path,
            fractional_threshold=0.5,
        )
    assert exc_miss.value.code == "INVALID_ARGUMENT"
    assert exc_miss.value.details is not None
    assert exc_miss.value.details.get("reason") == "MISSING_MAXIMUM_FRACTIONAL_VALUE"

    # 2. Pixel value > MaximumFractionalValue -> INVALID_ARGUMENT
    plane_over = plane_ok.copy()
    plane_over[0, 0] = 1500
    p_over = _write_16bit_frac(tmp_path / "frac16_over.dcm", plane_over, max_frac=1000)
    with pytest.raises(DicomDecodeError) as exc_over:
        import_binary_seg_for_ct(
            p_over,
            tmp_path / "out_f16_over",
            target_ct=target_ct,
            allowed_root=tmp_path,
            fractional_threshold=0.5,
        )
    assert exc_over.value.code == "INVALID_ARGUMENT"
    assert exc_over.value.details is not None
    assert exc_over.value.details.get("reason") == "FRACTIONAL_VALUE_EXCEEDS_MAXIMUM"

    # 3. 16-bit allocation budget accounts for 2 bytes/pixel: 1*14*16*2 = 448 bytes > 300 (while 1-byte=224 <= 300)!
    p_valid = _write_16bit_frac(tmp_path / "frac16_valid.dcm", plane_ok, max_frac=1000)
    with pytest.raises(DicomDecodeError) as exc_cap:
        import_binary_seg_for_ct(
            p_valid,
            tmp_path / "out_f16_cap",
            target_ct=target_ct,
            allowed_root=tmp_path,
            fractional_threshold=0.5,
            max_allocation_bytes=300,
        )
    assert exc_cap.value.code == "LIMIT_EXCEEDED"
    assert exc_cap.value.details is not None
    assert exc_cap.value.details.get("requiredBytes") == 448

    # 4. Valid 16-bit FRACTIONAL with explicit max=1000 and threshold=0.5 -> keeps 600 (8 voxels)
    res_ok = import_binary_seg_for_ct(
        p_valid,
        tmp_path / "out_f16_ok",
        target_ct=target_ct,
        allowed_root=tmp_path,
        fractional_threshold=0.5,
    )
    assert res_ok["segments"][0]["voxelCount"] == 8
    assert res_ok["sourceSeg"]["maximumFractionalValue"] == 1000


def test_vascular_territory_coincident_endpoints_and_invalid_centerline_segment(
    tmp_path: pathlib.Path,
) -> None:
    """HV-6 / Spec #3: coincident endpoints and unknown centerlineSegmentId fail closed with INVALID_ARGUMENT & zero staged files."""
    grid = _make_grid(12, 12, 6, spacing=(1.0, 1.0, 2.0))
    organ = np.zeros((6, 12, 12), dtype=np.uint8)
    organ[1:5, 2:10, 2:10] = 1
    va = np.zeros((6, 12, 12), dtype=np.uint8)
    va[2:4, 3:9, 3:5] = 1
    vb = np.zeros((6, 12, 12), dtype=np.uint8)
    vb[2:4, 3:9, 7:9] = 1

    seg_o = _stage_segment(tmp_path / "in_vc", grid, organ, segment_id="seg-organ", segment_number=1, label="Organ")
    seg_a = _stage_segment(tmp_path / "in_vc", grid, va, segment_id="seg-va", segment_number=2, label="VA")
    seg_b = _stage_segment(tmp_path / "in_vc", grid, vb, segment_id="seg-vb", segment_number=3, label="VB")

    # 1. Invalid centerlineSegmentId -> INVALID_ARGUMENT with zero staged files
    out_bad_seg = tmp_path / "out_bad_cl_seg"
    with pytest.raises(P1OperatorError) as exc_seg:
        run_vascular_territory_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "organSegment": seg_o,
                "vesselSegments": [seg_a, seg_b],
                "computeCenterline": True,
                "centerlineSegmentId": "seg-does-not-exist",
                "centerlineEndpointsLPS": [[3.0, 4.0, 4.0], [3.0, 8.0, 4.0]],
                "outputDir": str(out_bad_seg),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_bad_seg),
            }
        )
    assert exc_seg.value.code == "INVALID_ARGUMENT"
    assert exc_seg.value.details is not None
    assert exc_seg.value.details.get("reason") == "INVALID_CENTERLINE_SEGMENT"
    assert not out_bad_seg.exists() or list(out_bad_seg.iterdir()) == []

    # 2. Coincident centerline endpoints -> INVALID_ARGUMENT (COINCIDENT_CENTERLINE_ENDPOINTS) & zero staged files!
    out_coinc = tmp_path / "out_coinc"
    with pytest.raises(P1OperatorError) as exc_coinc:
        run_vascular_territory_operation(
            {
                "schemaVersion": 1,
                "regularGrid": grid,
                "organSegment": seg_o,
                "vesselSegments": [seg_a, seg_b],
                "computeCenterline": True,
                "centerlineSegmentId": "seg-va",
                "centerlineEndpointsLPS": [[3.0, 4.0, 4.0], [3.1, 4.1, 4.0]],
                "outputDir": str(out_coinc),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_coinc),
            }
        )
    assert exc_coinc.value.code == "INVALID_ARGUMENT"
    assert exc_coinc.value.details is not None
    assert exc_coinc.value.details.get("reason") == "COINCIDENT_CENTERLINE_ENDPOINTS"
    assert not out_coinc.exists() or list(out_coinc.iterdir()) == []
