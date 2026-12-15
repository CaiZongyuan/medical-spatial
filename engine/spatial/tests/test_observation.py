"""Tests for headless 2D observation engine (MS-19 / OBS-01)."""

from __future__ import annotations

import math
import pathlib
import struct

import numpy as np
import pytest
import SimpleITK as sitk

from medical_spatial_engine.geometry import SCHEMA_VERSION, voxel_to_world_lps
from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.observation import (
    ObservationError,
    encode_png_gray_u8,
    encode_png_rgb_u8,
    pixel_to_world_lps,
    run_image_crop_operation,
    run_image_sample_operation,
    run_image_slice_operation,
    run_segmentation_overlay_operation,
    world_lps_to_pixel,
)
from medical_spatial_engine.protocol import handle_message


def _make_oblique_grid(
    dims: tuple[int, int, int] = (24, 20, 16),
    *,
    dtype: str = "int16",
    frame_id: str = "frame-phantom-oblique",
) -> dict:
    # Anisotropic + oblique orthonormal basis in patient LPS mm
    theta = math.radians(23.0)
    phi = math.radians(-14.0)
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
    spacing = np.array([0.75, 0.9, 2.5], dtype=np.float64)
    v2w = np.eye(4, dtype=np.float64)
    v2w[:3, :3] = rot @ np.diag(spacing)
    v2w[:3, 3] = np.array([-112.5, -88.25, -240.0], dtype=np.float64)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": {
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": list(dims),
        "voxelToWorld": [float(x) for x in v2w.reshape(16)],
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _write_phantom_volume(
    tmp_path: pathlib.Path,
    grid: dict,
    *,
    landmark_xyz: tuple[int, int, int] = (11, 8, 7),
    landmark_raw: int = 1277,
) -> tuple[pathlib.Path, np.ndarray]:
    nx, ny, nz = grid["dimensionsXYZ"]
    # Smooth gradient + distinct bright landmark impulse at landmark_xyz
    z_i = np.arange(nz, dtype=np.int16)[:, None, None]
    y_i = np.arange(ny, dtype=np.int16)[None, :, None]
    x_i = np.arange(nx, dtype=np.int16)[None, None, :]
    vol = (1000 + x_i * 5 + y_i * 7 + z_i * 11).astype("<i2")
    lx, ly, lz = landmark_xyz
    vol[lz, ly, lx] = np.int16(landmark_raw)
    vol_path = tmp_path / "phantom.bin"
    vol_path.write_bytes(vol.tobytes(order="C"))
    return vol_path, vol


def _decode_png_ihdr(png_bytes: bytes) -> tuple[int, int, int]:
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    assert png_bytes[12:16] == b"IHDR"
    w, h, bit_depth, color_type = struct.unpack(">IIBB", png_bytes[16:26])
    assert bit_depth == 8
    return w, h, color_type


def test_pure_stdlib_png_roundtrips_with_simpleitk(tmp_path: pathlib.Path) -> None:
    gray = np.arange(15, dtype=np.uint8).reshape((3, 5))
    gray_png = encode_png_gray_u8(gray)
    w, h, color_type = _decode_png_ihdr(gray_png)
    assert (w, h, color_type) == (5, 3, 0)
    gray_path = tmp_path / "gray.png"
    gray_path.write_bytes(gray_png)
    read_gray = sitk.GetArrayFromImage(sitk.ReadImage(str(gray_path)))
    np.testing.assert_array_equal(read_gray, gray)

    rgb = np.zeros((4, 6, 3), dtype=np.uint8)
    rgb[1, 2] = [231, 76, 60]
    rgb[3, 5] = [46, 204, 113]
    rgb_png = encode_png_rgb_u8(rgb)
    w2, h2, ct2 = _decode_png_ihdr(rgb_png)
    assert (w2, h2, ct2) == (6, 4, 2)
    rgb_path = tmp_path / "rgb.png"
    rgb_path.write_bytes(rgb_png)
    read_rgb = sitk.GetArrayFromImage(sitk.ReadImage(str(rgb_path)))
    np.testing.assert_array_equal(read_rgb, rgb)


@pytest.mark.parametrize("plane", ["axial", "coronal", "sagittal"])
@pytest.mark.parametrize("rotate_deg", [0, 90, 180, 270])
@pytest.mark.parametrize("flip_h", [False, True])
@pytest.mark.parametrize("flip_v", [False, True])
@pytest.mark.parametrize("scale_factor", [0.5, 1.0, 2.0, 3.0])
def test_backprojection_invariance_all_planes_transforms_on_oblique_phantom(
    tmp_path: pathlib.Path,
    plane: str,
    rotate_deg: int,
    flip_h: bool,
    flip_v: bool,
    scale_factor: float,
) -> None:
    grid = _make_oblique_grid((24, 20, 16))
    landmark_xyz = (11, 8, 7)
    landmark_lps = voxel_to_world_lps(grid, [float(v) for v in landmark_xyz])
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=landmark_xyz, landmark_raw=1400)
    out_dir = tmp_path / "out"

    slice_idx = {"axial": landmark_xyz[2], "coronal": landmark_xyz[1], "sagittal": landmark_xyz[0]}[plane]

    res = run_image_slice_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(tmp_path),
            "plane": plane,
            "sliceIndex": slice_idx,
            "windowWidth": 400.0,
            "windowLevel": 40.0,
            "rotateDeg": rotate_deg,
            "flipHorizontal": flip_h,
            "flipVertical": flip_v,
            "scaleFactor": scale_factor,
        }
    )

    assert res["missingFrameFlag"] is False
    assert res["clipped"] is False
    assert res["pixelConvention"] == "zero-based pixel center"
    assert res["frameId"] == "frame-phantom-oblique"

    # Project ground-truth 3D landmark LPS into transformed observation pixel coordinates
    proj = world_lps_to_pixel(
        res["originLPS"],
        res["stepULPS"],
        res["stepVLPS"],
        res["widthPx"],
        res["heightPx"],
        landmark_lps,
    )
    assert proj["inBounds"] is True
    assert proj["planeDistanceMm"] <= 1e-9

    # Back-project (u, v) back to 3D LPS and assert error <= 1e-4 mm
    rt_lps = pixel_to_world_lps(
        res["originLPS"],
        res["stepULPS"],
        res["stepVLPS"],
        proj["u"],
        proj["v"],
    )
    err_mm = math.dist(landmark_lps, rt_lps)
    assert err_mm <= 1e-4

    # Verify the rendered PNG pixel at projected (u, v) actually contains the bright landmark impulse!
    if scale_factor >= 1.0:
        png_path = out_dir / res["stagedPngFileName"]
        png_arr = sitk.GetArrayFromImage(sitk.ReadImage(str(png_path)))
        assert png_arr.shape == (res["heightPx"], res["widthPx"])
        pu = int(math.floor(proj["u"] + 0.5))
        pv = int(math.floor(proj["v"] + 0.5))
        # Landmark raw=1400 -> HU=376 -> clipped to 255 at WW=400, WL=40 (high=240)
        assert int(png_arr[pv, pu]) == 255


def test_edge_clamped_crop_and_missing_frame_flag(tmp_path: pathlib.Path) -> None:
    grid = _make_oblique_grid((24, 20, 16))
    landmark_xyz = (2, 18, 7)  # near edge of axial plane
    landmark_lps = voxel_to_world_lps(grid, [float(v) for v in landmark_xyz])
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=landmark_xyz, landmark_raw=1400)
    out_dir = tmp_path / "out"

    # Edge-extending crop on axial z=7 with rotation + flip + 2x scale
    crop_res = run_image_crop_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(tmp_path),
            "plane": "axial",
            "sliceIndex": 7,
            "crop": {"uRange": [-5, 8], "vRange": [14, 25]},
            "rotateDeg": 90,
            "flipHorizontal": True,
            "scaleFactor": 2.0,
        }
    )
    assert crop_res["clipped"] is True
    assert crop_res["missingFrameFlag"] is False
    assert crop_res["requestedVoxelBounds"] == {
        "xRange": [-5, 8],
        "yRange": [14, 25],
        "zRange": [7, 8],
    }
    assert crop_res["actualVoxelBounds"] == {
        "xRange": [0, 8],
        "yRange": [14, 20],
        "zRange": [7, 8],
    }
    # Native crop is 8x6 -> rotated 90 deg is 6x8 -> 2x scale is 12x16
    assert (crop_res["widthPx"], crop_res["heightPx"]) == (12, 16)

    proj = world_lps_to_pixel(
        crop_res["originLPS"],
        crop_res["stepULPS"],
        crop_res["stepVLPS"],
        crop_res["widthPx"],
        crop_res["heightPx"],
        landmark_lps,
    )
    assert proj["inBounds"] is True
    assert proj["planeDistanceMm"] <= 1e-9
    rt_lps = pixel_to_world_lps(
        crop_res["originLPS"], crop_res["stepULPS"], crop_res["stepVLPS"], proj["u"], proj["v"]
    )
    assert math.dist(landmark_lps, rt_lps) <= 1e-4

    # Out-of-bounds slice without allowMissingFrame -> INVALID_ARGUMENT
    with pytest.raises(ObservationError) as exc_info:
        run_image_slice_operation(
            {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {
                    "volumeBinaryPath": str(vol_path),
                    "regularGrid": grid,
                    "rescaleSlope": 1.0,
                    "rescaleIntercept": -1024.0,
                    "intensityUnit": "HU",
                },
                "outputDir": str(out_dir),
                "plane": "axial",
                "sliceIndex": 99,
            }
        )
    assert exc_info.value.code == "INVALID_ARGUMENT"

    # Out-of-bounds slice WITH allowMissingFrame=True -> explicit missingFrameFlag=True
    missing_res = run_image_slice_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "outputDir": str(out_dir),
            "plane": "axial",
            "sliceIndex": 99,
            "allowMissingFrame": True,
        }
    )
    assert missing_res["missingFrameFlag"] is True
    assert missing_res["clipped"] is True
    assert missing_res["actualVoxelBounds"]["zRange"] == [99, 99]

    # centerLPS + extentMm crop automatically derives sliceIndex and preserves exact LPS back-projection
    center_res = run_image_crop_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(tmp_path),
            "plane": "coronal",
            "centerLPS": landmark_lps,
            "extentMm": [8.0, 12.0],
            "rotateDeg": 180,
            "flipVertical": True,
            "scaleFactor": 2.0,
        }
    )
    assert center_res["sliceIndex"] == landmark_xyz[1]
    assert center_res["clipped"] is True  # landmark is at x=2 near edge
    proj_c = world_lps_to_pixel(
        center_res["originLPS"],
        center_res["stepULPS"],
        center_res["stepVLPS"],
        center_res["widthPx"],
        center_res["heightPx"],
        landmark_lps,
    )
    assert proj_c["inBounds"] is True
    assert proj_c["planeDistanceMm"] <= 1e-9
    rt_c = pixel_to_world_lps(
        center_res["originLPS"],
        center_res["stepULPS"],
        center_res["stepVLPS"],
        proj_c["u"],
        proj_c["v"],
    )
    assert math.dist(landmark_lps, rt_c) <= 1e-4


def test_image_sample_raw_calibration_independent_of_window_level(tmp_path: pathlib.Path) -> None:
    grid = _make_oblique_grid((24, 20, 16))
    landmark_xyz = (11, 8, 7)
    landmark_lps = voxel_to_world_lps(grid, [float(v) for v in landmark_xyz])
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=landmark_xyz, landmark_raw=1101)
    out_dir = tmp_path / "out"

    # Render two slices at radically different W/L (soft tissue vs bone)
    s1 = run_image_slice_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "outputDir": str(out_dir),
            "plane": "axial",
            "sliceIndex": 7,
            "windowWidth": 400.0,
            "windowLevel": 40.0,
        }
    )
    s2 = run_image_slice_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "outputDir": str(out_dir),
            "plane": "axial",
            "sliceIndex": 7,
            "windowWidth": 2000.0,
            "windowLevel": 500.0,
        }
    )
    # Rendered PNGs differ because W/L changed
    assert s1["pngSha256"] != s2["pngSha256"]

    # Sample at landmark LPS + voxel + out-of-bounds + ROI
    sample = run_image_sample_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "pointsLPS": [landmark_lps, [9999.0, 9999.0, 9999.0]],
            "voxelsIjk": [[11, 8, 7]],
            "roiIjk": [10, 13, 7, 10, 6, 9],
        }
    )
    assert sample["displayWindowLevelApplied"] is False
    assert sample["unit"] == "HU"
    assert len(sample["samples"]) == 3

    pt_lps = sample["samples"][0]
    assert pt_lps["inBounds"] is True
    assert pt_lps["voxelIjk"] == [11, 8, 7]
    assert pt_lps["rawValue"] == 1101.0
    assert pt_lps["calibratedValue"] == 77.0  # 1101 * 1 - 1024

    pt_oob = sample["samples"][1]
    assert pt_oob["inBounds"] is False
    assert pt_oob["rawValue"] is None
    assert pt_oob["calibratedValue"] is None

    pt_vox = sample["samples"][2]
    assert pt_vox["calibratedValue"] == 77.0
    assert math.dist(pt_vox["worldLPS"], landmark_lps) <= 1e-6

    roi = sample["roiStats"]
    assert roi["count"] == 27
    assert roi["clipped"] is False
    assert roi["unit"] == "HU"
    assert roi["min"] <= 77.0 <= roi["max"]


def test_segmentation_overlay_overlaps_and_spatial_mismatch(tmp_path: pathlib.Path) -> None:
    grid = _make_oblique_grid((24, 20, 16))
    seg_grid = dict(grid)
    seg_grid["dtype"] = "uint8"

    vol_path, _ = _write_phantom_volume(tmp_path, grid)
    out_dir = tmp_path / "out"

    # Build two overlapping D05 Zstd checkpoints: Liver covers [6..16, 5..15, 5..11], Tumor covers [9..13, 7..11, 6..9]
    nz, ny, nx = 16, 20, 24
    liver_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    liver_mask[5:11, 5:15, 6:16] = 1
    tumor_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    tumor_mask[6:9, 7:11, 9:13] = 1

    liver_manifest, liver_bytes = encode_mask_checkpoint(
        liver_mask, reference_grid=seg_grid, segment_number=1, segment_label="Liver"
    )
    tumor_manifest, tumor_bytes = encode_mask_checkpoint(
        tumor_mask, reference_grid=seg_grid, segment_number=2, segment_label="Tumor_1"
    )
    liver_ckpt = tmp_path / "liver.ckpt"
    tumor_ckpt = tmp_path / "tumor.ckpt"
    liver_ckpt.write_bytes(liver_bytes)
    tumor_ckpt.write_bytes(tumor_bytes)

    segments_spec = [
        {
            "segmentId": "seg-1-liver",
            "segmentNumber": 1,
            "label": "Liver",
            "checkpointManifest": liver_manifest,
            "checkpointPayloadPath": str(liver_ckpt),
            "colorRgb": [46, 204, 113],
        },
        {
            "segmentId": "seg-2-tumor",
            "segmentNumber": 2,
            "label": "Tumor_1",
            "checkpointManifest": tumor_manifest,
            "checkpointPayloadPath": str(tumor_ckpt),
            "colorRgb": [231, 76, 60],
        },
    ]

    # Axial z=7: liver has 10*10=100 px, tumor has 4*4=16 px, overlap=16 px
    ov_axial = run_segmentation_overlay_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "segmentationGrid": seg_grid,
            "segments": segments_spec,
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(tmp_path),
            "plane": "axial",
            "sliceIndex": 7,
            "opacity": 0.5,
        }
    )
    assert ov_axial["hitCountsOnSlice"] == {"seg-1-liver": 100, "seg-2-tumor": 16}
    assert ov_axial["overlapPixelCount"] == 16
    png_rgb = sitk.GetArrayFromImage(sitk.ReadImage(str(out_dir / ov_axial["stagedPngFileName"])))
    assert png_rgb.shape == (20, 24, 3)

    # Coronal y=8: liver has x in [6..16) (10) x z in [5..11) (6) = 60, tumor has 4x3 = 12, overlap = 12
    ov_coronal = run_segmentation_overlay_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "segmentationGrid": seg_grid,
            "segments": segments_spec,
            "outputDir": str(out_dir),
            "plane": "coronal",
            "sliceIndex": 8,
        }
    )
    assert ov_coronal["hitCountsOnSlice"] == {"seg-1-liver": 60, "seg-2-tumor": 12}
    assert ov_coronal["overlapPixelCount"] == 12

    # Sagittal x=11: liver has y in [5..15) (10) x z in [5..11) (6) = 60, tumor has 4x3 = 12, overlap = 12
    ov_sag = run_segmentation_overlay_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "segmentationGrid": seg_grid,
            "segments": segments_spec,
            "outputDir": str(out_dir),
            "plane": "sagittal",
            "sliceIndex": 11,
        }
    )
    assert ov_sag["hitCountsOnSlice"] == {"seg-1-liver": 60, "seg-2-tumor": 12}
    assert ov_sag["overlapPixelCount"] == 12

    # Mismatched grid (different frameId) -> SPATIAL_MISMATCH
    bad_grid = _make_oblique_grid((24, 20, 16), dtype="uint8", frame_id="frame-other")
    with pytest.raises(ObservationError) as exc_info:
        run_segmentation_overlay_operation(
            {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {
                    "volumeBinaryPath": str(vol_path),
                    "regularGrid": grid,
                },
                "segmentationGrid": bad_grid,
                "segments": segments_spec,
                "outputDir": str(out_dir),
                "plane": "axial",
                "sliceIndex": 7,
            }
        )
    assert exc_info.value.code == "SPATIAL_MISMATCH"


def test_budget_limits_rejected_before_allocation_via_protocol(tmp_path: pathlib.Path) -> None:
    grid = _make_oblique_grid((24, 20, 16))
    vol_path, _ = _write_phantom_volume(tmp_path, grid)
    out_dir = tmp_path / "out"

    # Over-budget scaleFactor -> LIMIT_EXCEEDED via worker protocol
    resp, should_exit = handle_message(
        {
            "schemaVersion": SCHEMA_VERSION,
            "id": "obs-limit-1",
            "type": "operation",
            "operation": "image.slice",
            "payload": {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": grid},
                "outputDir": str(out_dir),
                "plane": "axial",
                "sliceIndex": 5,
                "scaleFactor": 16.0,
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is False
    assert resp["error"]["code"] == "LIMIT_EXCEEDED"

    # Over-budget maxPixels -> LIMIT_EXCEEDED
    resp2, _ = handle_message(
        {
            "schemaVersion": SCHEMA_VERSION,
            "id": "obs-limit-2",
            "type": "operation",
            "operation": "image.slice",
            "payload": {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": grid},
                "outputDir": str(out_dir),
                "plane": "axial",
                "sliceIndex": 5,
                "maxPixels": 100,
            },
        }
    )
    assert resp2["ok"] is False
    assert resp2["error"]["code"] == "LIMIT_EXCEEDED"

    # Over-budget sample ROI voxels -> LIMIT_EXCEEDED
    resp3, _ = handle_message(
        {
            "schemaVersion": SCHEMA_VERSION,
            "id": "obs-limit-3",
            "type": "operation",
            "operation": "image.sample",
            "payload": {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": grid},
                "roiIjk": [0, 24, 0, 20, 0, 16],
                "maxRoiVoxels": 100,
            },
        }
    )
    assert resp3["ok"] is False
    assert resp3["error"]["code"] == "LIMIT_EXCEEDED"
