"""Tests for MS-40 (OBS-02.a) multi-scale headless observation engine.

Covers:
- `image.overview`: orientation, LPS coverage, per-segment bboxes, downsampleFactor,
  sliceStride, coveredSliceIndices, suitableForPreciseWrite=False, provider downsampling.
- `image.montage`: ordered multi-slice grid, per-tile pixelRect/affine mapping, explicit
  missingFrame blank tiles (never clamped/duplicated), allowMissingFrames=False rejection.
- Geometric back-projection invariants across flipX, flipY, rotate 0/90/180/270, zoom,
  crop, montage tile offset + gutter, and simulated model-adapter/provider downsampling.
- Native-resolution vs downsampled `image.crop` write-eligibility flags.
- JSONL protocol dispatch for `image.overview` and `image.montage`.
"""

from __future__ import annotations

import math
import pathlib
import struct
import zlib

import numpy as np
import pytest

from medical_spatial_engine.geometry import SCHEMA_VERSION, voxel_to_world_lps
from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.observation import (
    ObservationError,
    apply_provider_downsample_mapping,
    montage_pixel_to_world_lps,
    pixel_to_world_lps,
    run_image_crop_operation,
    run_image_montage_operation,
    run_image_overview_operation,
    run_image_sample_operation,
    world_lps_to_pixel,
)
from medical_spatial_engine.protocol import handle_message


def _make_oblique_grid(
    dims: tuple[int, int, int] = (24, 20, 16),
    *,
    dtype: str = "int16",
    frame_id: str = "frame-ms40-oblique",
) -> dict:
    theta = math.radians(19.0)
    phi = math.radians(-11.0)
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
    spacing = np.array([0.8, 0.9, 2.0], dtype=np.float64)
    v2w = np.eye(4, dtype=np.float64)
    v2w[:3, :3] = rot @ np.diag(spacing)
    v2w[:3, 3] = np.array([-90.0, -75.0, -180.0], dtype=np.float64)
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
    landmark_xyz: tuple[int, int, int] = (12, 9, 7),
    landmark_raw: int = 1324,
) -> tuple[pathlib.Path, np.ndarray]:
    nx, ny, nz = grid["dimensionsXYZ"]
    z_i = np.arange(nz, dtype=np.int16)[:, None, None]
    y_i = np.arange(ny, dtype=np.int16)[None, :, None]
    x_i = np.arange(nx, dtype=np.int16)[None, None, :]
    vol = (1000 + x_i * 4 + y_i * 6 + z_i * 9).astype("<i2")
    lx, ly, lz = landmark_xyz
    vol[lz, ly, lx] = np.int16(landmark_raw)
    vol_path = tmp_path / "phantom_ms40.bin"
    vol_path.write_bytes(vol.tobytes(order="C"))
    return vol_path, vol


def _decode_png_pixels(png_bytes: bytes) -> tuple[int, int, int, np.ndarray]:
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    pos = 8
    w = h = color_type = 0
    idat_chunks: list[bytes] = []
    while pos < len(png_bytes):
        length = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        ctype = png_bytes[pos + 4 : pos + 8]
        data = png_bytes[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            w, h, bit_depth, color_type = struct.unpack(">IIBB", data[:10])
            assert bit_depth == 8
        elif ctype == b"IDAT":
            idat_chunks.append(data)
        elif ctype == b"IEND":
            break
    raw = zlib.decompress(b"".join(idat_chunks))
    channels = 3 if color_type == 2 else 1
    row_stride = w * channels + 1
    arr = np.frombuffer(raw, dtype=np.uint8).reshape((h, row_stride))
    assert np.all(arr[:, 0] == 0)
    pixels = arr[:, 1:]
    if channels == 3:
        return w, h, color_type, pixels.reshape((h, w, 3))
    return w, h, color_type, pixels.reshape((h, w))


def _make_segment_spec(
    tmp_path: pathlib.Path,
    grid: dict,
    *,
    seg_id: str,
    seg_num: int,
    label: str,
    mask_zyx: np.ndarray,
) -> dict:
    seg_grid = {**grid, "dtype": "uint8"}
    manifest, payload_bytes = encode_mask_checkpoint(
        mask_zyx, reference_grid=seg_grid, segment_number=seg_num, segment_label=label
    )
    payload_path: str | None = None
    if payload_bytes:
        p = tmp_path / f"{seg_id}.zst"
        p.write_bytes(payload_bytes)
        payload_path = str(p)
    return {
        "segmentId": seg_id,
        "segmentNumber": seg_num,
        "label": label,
        "checkpointManifest": manifest,
        "checkpointPayloadPath": payload_path,
    }


def test_image_overview_reports_coverage_orientation_bboxes_and_non_writable(tmp_path: pathlib.Path):
    grid = _make_oblique_grid((24, 20, 16))
    vol_path, _ = _write_phantom_volume(tmp_path, grid)
    out_dir = tmp_path / "out"

    nx, ny, nz = grid["dimensionsXYZ"]
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[5:10, 6:12, 10:16] = 1
    seg_spec = _make_segment_spec(
        tmp_path, grid, seg_id="seg-tumor", seg_num=1, label="Tumor_1", mask_zyx=mask
    )

    res = run_image_overview_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "segmentationGrid": {**grid, "dtype": "uint8"},
            "segments": [seg_spec],
            "outputDir": str(out_dir),
            "plane": "axial",
            "downsampleFactor": 2,
            "sliceStride": 3,
            "providerDownsampleScale": 0.5,
        }
    )

    assert res["suitableForPreciseWrite"] is False
    assert res["isNativeResolution"] is False
    assert res["downsampleFactor"] == 2
    assert res["sliceStride"] == 3
    assert res["coveredSliceIndices"] == [0, 3, 6, 9, 12, 15]
    assert res["totalSlicesAlongPlane"] == 16
    assert res["orientation"]["oblique"] is True
    assert len(res["orientation"]["anatomicalOrientationCode"]) == 3
    assert res["renderedWidthPx"] == 12
    assert res["renderedHeightPx"] == 10
    assert res["deliveredWidthPx"] == 6
    assert res["deliveredHeightPx"] == 5
    assert math.isclose(res["providerDownsampleRatio"], 0.5, abs_tol=1e-9)

    # Physical coverage matches all 8 voxel corners
    v2w = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    corners = np.array(
        [[x, y, z, 1.0] for x in (0, nx - 1) for y in (0, ny - 1) for z in (0, nz - 1)]
    )
    lps = (corners @ v2w.T)[:, :3]
    assert np.allclose(res["physicalCoverageMinLPS"], np.min(lps, axis=0), atol=1e-6)
    assert np.allclose(res["physicalCoverageMaxLPS"], np.max(lps, axis=0), atol=1e-6)

    # Segment bbox & centroid check
    assert len(res["segmentBoundingBoxes"]) == 1
    sb = res["segmentBoundingBoxes"][0]
    assert sb["segmentId"] == "seg-tumor"
    assert sb["bboxIjk"] == [10, 16, 6, 12, 5, 10]
    assert sb["voxelCount"] == 5 * 6 * 6
    expected_centroid = voxel_to_world_lps(grid, [12.5, 8.5, 7.0])
    assert np.allclose(sb["centroidLPS"], expected_centroid, atol=1e-6)

    # Delivered PNG matches deliveredWidthPx x deliveredHeightPx RGB
    png_bytes = (out_dir / res["stagedPngFileName"]).read_bytes()
    w, h, color_type, _ = _decode_png_pixels(png_bytes)
    assert (w, h, color_type) == (6, 5, 2)


def test_image_montage_missing_frames_explicit_blank_and_never_clamped(tmp_path: pathlib.Path):
    grid = _make_oblique_grid((16, 12, 8))
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=(8, 6, 3))
    out_dir = tmp_path / "out"

    res = run_image_montage_operation(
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
            "sliceIndices": [-1, 0, 3, 9],
            "columns": 2,
            "rows": 2,
            "gutterPx": 2,
            "allowMissingFrames": True,
        }
    )

    assert res["tileCount"] == 4
    assert res["validTileCount"] == 2
    assert res["missingFrameCount"] == 2
    assert res["suitableForPreciseWrite"] is False
    assert res["widthPx"] == 2 * 16 + 2
    assert res["heightPx"] == 2 * 12 + 2

    png_bytes = (out_dir / res["stagedPngFileName"]).read_bytes()
    w, h, color_type, img = _decode_png_pixels(png_bytes)
    assert (w, h, color_type) == (34, 26, 0)

    # Tile 0 (slice -1) and Tile 3 (slice 9) must be missingFrame=True and strictly all-zero blank!
    t0, t1, t2, t3 = res["tiles"]
    assert t0["missingFrame"] is True
    assert t0["suitableForPreciseWrite"] is False
    assert t1["missingFrame"] is False
    assert t1["suitableForPreciseWrite"] is True
    assert t2["missingFrame"] is False
    assert t3["missingFrame"] is True
    assert t3["suitableForPreciseWrite"] is False

    r0 = t0["pixelRect"]
    r3 = t3["pixelRect"]
    assert int(np.max(img[r0["y"] : r0["y"] + r0["height"], r0["x"] : r0["x"] + r0["width"]])) == 0
    assert int(np.max(img[r3["y"] : r3["y"] + r3["height"], r3["x"] : r3["x"] + r3["width"]])) == 0

    # Valid tiles have non-zero image content
    r1 = t1["pixelRect"]
    assert int(np.max(img[r1["y"] : r1["y"] + r1["height"], r1["x"] : r1["x"] + r1["width"]])) > 0

    # montage_pixel_to_world_lps rejects missing frame tile AND gutter pixel!
    miss_res = montage_pixel_to_world_lps(res["tiles"], r0["x"] + 2, r0["y"] + 2)
    assert miss_res["ok"] is False
    assert miss_res["reason"] == "MISSING_FRAME"

    gutter_res = montage_pixel_to_world_lps(res["tiles"], 16.5, 5.0)
    assert gutter_res["ok"] is False
    assert gutter_res["reason"] == "OUT_OF_TILE_BOUNDS"

    # allowMissingFrames=False rejects out-of-range slice immediately
    with pytest.raises(ObservationError) as exc_info:
        run_image_montage_operation(
            {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {
                    "volumeBinaryPath": str(vol_path),
                    "regularGrid": grid,
                },
                "outputDir": str(out_dir),
                "plane": "axial",
                "sliceIndices": [0, 99],
                "allowMissingFrames": False,
            }
        )
    assert exc_info.value.code == "INVALID_ARGUMENT"


@pytest.mark.parametrize("plane", ["axial", "coronal", "sagittal"])
@pytest.mark.parametrize("rotate_deg", [0, 90, 180, 270])
@pytest.mark.parametrize("flip_h", [False, True])
@pytest.mark.parametrize("flip_v", [False, True])
@pytest.mark.parametrize("scale_factor", [1.0, 2.0])
def test_montage_and_crop_exact_backprojection_across_all_transforms(
    tmp_path: pathlib.Path,
    plane: str,
    rotate_deg: int,
    flip_h: bool,
    flip_v: bool,
    scale_factor: float,
):
    grid = _make_oblique_grid((20, 16, 12))
    landmark = (10, 7, 5)
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=landmark, landmark_raw=1424)
    out_dir = tmp_path / "out"
    true_lps = voxel_to_world_lps(grid, list(landmark))

    slice_idx = landmark[2] if plane == "axial" else (landmark[1] if plane == "coronal" else landmark[0])

    # 1. Montage with crop + gutter + transforms -> exact back-projection to true voxel LPS (< 1e-6 mm)
    montage = run_image_montage_operation(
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
            "plane": plane,
            "sliceIndices": [slice_idx - 1, slice_idx, slice_idx + 1],
            "columns": 2,
            "rows": 2,
            "gutterPx": 2,
            "crop": {"uRange": [2, 14], "vRange": [1, 11]},
            "rotateDeg": rotate_deg,
            "flipHorizontal": flip_h,
            "flipVertical": flip_v,
            "scaleFactor": scale_factor,
            "windowWidth": 400.0,
            "windowLevel": 40.0,
        }
    )

    center_tile = montage["tiles"][1]
    assert center_tile["sliceIndex"] == slice_idx
    assert center_tile["missingFrame"] is False
    assert center_tile["suitableForPreciseWrite"] is True

    proj = world_lps_to_pixel(
        center_tile["originLPS"],
        center_tile["stepULPS"],
        center_tile["stepVLPS"],
        center_tile["pixelRect"]["width"],
        center_tile["pixelRect"]["height"],
        true_lps,
    )
    assert proj["inBounds"] is True
    assert proj["planeDistanceMm"] < 1e-6

    # Back-project composite pixel (rect.x + u, rect.y + v) through montage_pixel_to_world_lps
    comp_u = center_tile["pixelRect"]["x"] + proj["u"]
    comp_v = center_tile["pixelRect"]["y"] + proj["v"]
    back = montage_pixel_to_world_lps(montage["tiles"], comp_u, comp_v)
    assert back["ok"] is True
    assert back["tileIndex"] == 1
    assert back["sliceIndex"] == slice_idx
    err_mm = float(np.linalg.norm(np.asarray(back["worldLPS"]) - np.asarray(true_lps)))
    assert err_mm < 1e-6

    # Also verify bright landmark pixel in actual PNG matches projected composite pixel!
    png_bytes = (out_dir / montage["stagedPngFileName"]).read_bytes()
    _, _, _, img = _decode_png_pixels(png_bytes)
    px_val = int(img[int(round(comp_v)), int(round(comp_u))])
    assert px_val == 255


def test_provider_downsampling_exact_subpixel_center_mapping_on_montage_and_crop(
    tmp_path: pathlib.Path,
):
    grid = _make_oblique_grid((24, 20, 12))
    landmark = (12, 10, 6)
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=landmark, landmark_raw=1424)
    out_dir = tmp_path / "out"
    true_lps = voxel_to_world_lps(grid, list(landmark))

    # Native crop first
    native_crop = run_image_crop_operation(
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
            "sliceIndex": 6,
            "crop": {"uRange": [4, 20], "vRange": [4, 16]},
            "rotateDeg": 90,
            "flipHorizontal": True,
        }
    )
    assert native_crop["isNativeResolution"] is True
    assert native_crop["suitableForPreciseWrite"] is True

    # Provider-downsampled crop (0.5x)
    deliv_crop = run_image_crop_operation(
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
            "sliceIndex": 6,
            "crop": {"uRange": [4, 20], "vRange": [4, 16]},
            "rotateDeg": 90,
            "flipHorizontal": True,
            "providerDownsampleScale": 0.5,
        }
    )
    assert deliv_crop["isNativeResolution"] is False
    assert deliv_crop["suitableForPreciseWrite"] is False
    assert deliv_crop["renderedWidthPx"] == native_crop["widthPx"]
    assert deliv_crop["renderedHeightPx"] == native_crop["heightPx"]
    assert deliv_crop["deliveredWidthPx"] == native_crop["widthPx"] // 2
    assert deliv_crop["deliveredHeightPx"] == native_crop["heightPx"] // 2

    # Pure helper matches worker output to < 1e-9 mm
    pure = apply_provider_downsample_mapping(
        native_crop["originLPS"],
        native_crop["stepULPS"],
        native_crop["stepVLPS"],
        native_crop["widthPx"],
        native_crop["heightPx"],
        deliv_crop["deliveredWidthPx"],
        deliv_crop["deliveredHeightPx"],
    )
    assert np.allclose(pure["originLPS"], deliv_crop["originLPS"], atol=1e-9)
    assert np.allclose(pure["stepULPS"], deliv_crop["stepULPS"], atol=1e-9)
    assert np.allclose(pure["stepVLPS"], deliv_crop["stepVLPS"], atol=1e-9)

    # Project true landmark into downsampled crop and back-project -> exact LPS (< 1e-6 mm)
    proj = world_lps_to_pixel(
        deliv_crop["originLPS"],
        deliv_crop["stepULPS"],
        deliv_crop["stepVLPS"],
        deliv_crop["widthPx"],
        deliv_crop["heightPx"],
        true_lps,
    )
    assert proj["inBounds"] is True
    rt = pixel_to_world_lps(
        deliv_crop["originLPS"],
        deliv_crop["stepULPS"],
        deliv_crop["stepVLPS"],
        proj["u"],
        proj["v"],
    )
    assert float(np.linalg.norm(np.asarray(rt) - np.asarray(true_lps))) < 1e-6

    # Provider-downsampled montage (0.5x) with 4 tiles + flip/rotate
    deliv_montage = run_image_montage_operation(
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
            "sliceIndices": [4, 5, 6, 7],
            "columns": 2,
            "rows": 2,
            "crop": {"uRange": [4, 20], "vRange": [4, 16]},
            "rotateDeg": 270,
            "flipVertical": True,
            "providerDownsampleScale": 0.5,
        }
    )
    assert deliv_montage["isNativeResolution"] is False
    assert deliv_montage["suitableForPreciseWrite"] is False
    tile_s6 = deliv_montage["tiles"][2]
    assert tile_s6["sliceIndex"] == 6
    assert tile_s6["suitableForPreciseWrite"] is False
    p_m = world_lps_to_pixel(
        tile_s6["originLPS"],
        tile_s6["stepULPS"],
        tile_s6["stepVLPS"],
        tile_s6["pixelRect"]["width"],
        tile_s6["pixelRect"]["height"],
        true_lps,
    )
    assert p_m["inBounds"] is True
    back_m = montage_pixel_to_world_lps(
        deliv_montage["tiles"],
        tile_s6["pixelRect"]["x"] + p_m["u"],
        tile_s6["pixelRect"]["y"] + p_m["v"],
    )
    assert back_m["ok"] is True
    assert float(np.linalg.norm(np.asarray(back_m["worldLPS"]) - np.asarray(true_lps))) < 1e-6

    # Confirm original voxel calibrated HU via image.sample at back-projected LPS
    sampled = run_image_sample_operation(
        {
            "schemaVersion": SCHEMA_VERSION,
            "volume": {
                "volumeBinaryPath": str(vol_path),
                "regularGrid": grid,
                "rescaleSlope": 1.0,
                "rescaleIntercept": -1024.0,
                "intensityUnit": "HU",
            },
            "pointsLPS": [back_m["worldLPS"]],
        }
    )
    assert sampled["samples"][0]["voxelIjk"] == list(landmark)
    assert sampled["samples"][0]["calibratedValue"] == 400.0  # 1424 - 1024


def test_protocol_dispatch_overview_and_montage(tmp_path: pathlib.Path):
    grid = _make_oblique_grid((16, 16, 8))
    vol_path, _ = _write_phantom_volume(tmp_path, grid, landmark_xyz=(8, 8, 4))
    out_dir = tmp_path / "out"

    resp_ov, should_exit = handle_message(
        {
            "schemaVersion": SCHEMA_VERSION,
            "id": "req-ov-1",
            "type": "operation",
            "operation": "image.overview",
            "payload": {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": grid},
                "outputDir": str(out_dir),
                "plane": "axial",
            },
        }
    )
    assert should_exit is False
    assert resp_ov["ok"] is True
    assert resp_ov["operation"] == "image.overview"
    assert resp_ov["result"]["suitableForPreciseWrite"] is False

    resp_mt, should_exit = handle_message(
        {
            "schemaVersion": SCHEMA_VERSION,
            "id": "req-mt-1",
            "type": "operation",
            "operation": "image.montage",
            "payload": {
                "schemaVersion": SCHEMA_VERSION,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": grid},
                "outputDir": str(out_dir),
                "plane": "axial",
                "sliceIndices": [2, 3, 4, 5],
            },
        }
    )
    assert should_exit is False
    assert resp_mt["ok"] is True
    assert resp_mt["operation"] == "image.montage"
    assert len(resp_mt["result"]["tiles"]) == 4
