"""Unit & integration tests for spatial_transform.py (MS-48 / SP-02.a)."""

from __future__ import annotations

import math
import pathlib
from typing import Any

import numpy as np
import pytest
import SimpleITK as sitk

from medical_spatial_engine.dicom_decode import (
    run_dicom_decode_ct_operation,
)
from medical_spatial_engine.geometry import (
    SCHEMA_VERSION,
    invert_affine_4x4,
    lps_to_ras,
    ras_to_lps,
    voxel_to_world_lps,
)
from medical_spatial_engine.mask_codec import (
    MaskCheckpointReader,
    encode_mask_checkpoint,
)
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_slice_digests_and_logical_sha256,
    run_seg_import_operation,
)
from medical_spatial_engine.spatial_transform import (
    SpatialTransformError,
    run_spatial_resample_operation,
    run_spatial_transform_point_operation,
)


def _translation_matrix(tx: float, ty: float, tz: float) -> list[float]:
    return [
        1.0, 0.0, 0.0, tx,
        0.0, 1.0, 0.0, ty,
        0.0, 0.0, 1.0, tz,
        0.0, 0.0, 0.0, 1.0,
    ]


def _rot_z_matrix(deg: float) -> list[float]:
    rad = math.radians(deg)
    c = math.cos(rad)
    s = math.sin(rad)
    return [
        c, -s, 0.0, 0.0,
        s, c, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]


def _make_grid(
    *,
    frame_id: str,
    dims: tuple[int, int, int],
    spacing: tuple[float, float, float],
    origin: tuple[float, float, float] = (0.0, 0.0, 0.0),
    rot_z_deg: float = 0.0,
    dtype: str = "float32",
) -> dict[str, Any]:
    rad = math.radians(rot_z_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    sx, sy, sz = spacing
    ox, oy, oz = origin
    affine = [
        c * sx, -s * sy, 0.0, ox,
        s * sx, c * sy, 0.0, oy,
        0.0, 0.0, sz, oz,
        0.0, 0.0, 0.0, 1.0,
    ]
    return {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": {
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": list(dims),
        "voxelToWorld": affine,
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


def _find_crlm_data_dir() -> pathlib.Path | None:
    for parent in pathlib.Path(__file__).resolve().parents:
        candidate = parent / ".scratch" / "data" / "tcia-crlm"
        if (candidate / "ct").is_dir() and (candidate / "seg").is_dir():
            return candidate
    return None


class TestSpatialTransformPoint:
    def test_slicer_t2_transform_order_parity_and_swap_detection(self) -> None:
        """Exact Slicer 5.12.4 T2 test from docs/research/slicer.md."""
        # RAS endpoints (2,3,4) and (5,7,4) -> LPS (-2,-3,4) and (-5,-7,4)
        p1_lps = ras_to_lps([2.0, 3.0, 4.0])
        p2_lps = ras_to_lps([5.0, 7.0, 4.0])
        assert p1_lps == [-2.0, -3.0, 4.0]
        assert p2_lps == [-5.0, -7.0, 4.0]

        # Translate +10mm along RAS +X == -10mm along LPS +X
        t_translate = {"kind": "affine4x4", "name": "translate-ras-x-10", "matrix": _translation_matrix(-10.0, 0.0, 0.0), "orderIndex": 0}
        # Rotate +90 deg around Z (right-handed, identical Z axis in RAS and LPS)
        t_rotate = {"kind": "affine4x4", "name": "rotate-z-90", "matrix": _rot_z_matrix(90.0), "orderIndex": 1}

        res_order_ab = run_spatial_transform_point_operation(
            {
                "schemaVersion": 1,
                "points": [p1_lps, p2_lps],
                "sourceFrameId": "frame-local",
                "targetFrameId": "frame-world",
                "unit": "mm",
                "coordinateSystem": "LPS",
                "direction": "source-to-target",
                "transforms": [t_translate, t_rotate],
                "verifyInverse": True,
            }
        )

        # Expected world LPS from docs/research/slicer.md: (3, -12, 4) and (7, -15, 4), line length 5 mm
        out_ab = res_order_ab["transformedPoints"]
        assert np.allclose(out_ab[0], [3.0, -12.0, 4.0], atol=1e-9)
        assert np.allclose(out_ab[1], [7.0, -15.0, 4.0], atol=1e-9)
        assert math.dist(out_ab[0], out_ab[1]) == pytest.approx(5.0, abs=1e-9)
        assert res_order_ab["inverseVerified"] is True
        assert res_order_ab["maxInverseErrorMm"] <= 1e-6
        assert res_order_ab["direction"] == "source-to-target"
        assert res_order_ab["inputFrameId"] == "frame-local"
        assert res_order_ab["outputFrameId"] == "frame-world"
        assert [step["name"] for step in res_order_ab["appliedTransforms"]] == [
            "translate-ras-x-10",
            "rotate-z-90",
        ]

        # Swapped transform order: rotate first, then translate -> distance still 5 mm, positions differ!
        res_order_ba = run_spatial_transform_point_operation(
            {
                "schemaVersion": 1,
                "points": [p1_lps, p2_lps],
                "sourceFrameId": "frame-local",
                "targetFrameId": "frame-world",
                "unit": "mm",
                "coordinateSystem": "LPS",
                "direction": "source-to-target",
                "transforms": [t_rotate, t_translate],
                "verifyInverse": True,
            }
        )
        out_ba = res_order_ba["transformedPoints"]
        assert np.allclose(out_ba[0], [-7.0, -2.0, 4.0], atol=1e-9)
        assert np.allclose(out_ba[1], [-3.0, -5.0, 4.0], atol=1e-9)
        assert math.dist(out_ba[0], out_ba[1]) == pytest.approx(5.0, abs=1e-9)
        assert not np.allclose(out_ab[0], out_ba[0], atol=1e-3)

        # Verify target-to-source direction with inverse matrix maps back to original LPS points
        res_inv = run_spatial_transform_point_operation(
            {
                "schemaVersion": 1,
                "points": out_ab,
                "sourceFrameId": "frame-local",
                "targetFrameId": "frame-world",
                "unit": "mm",
                "coordinateSystem": "LPS",
                "direction": "target-to-source",
                "transforms": [{"kind": "affine4x4", "matrix": res_order_ab["inverseMatrix"]}],
                "verifyInverse": True,
            }
        )
        assert res_inv["inputFrameId"] == "frame-world"
        assert res_inv["outputFrameId"] == "frame-local"
        assert np.allclose(res_inv["transformedPoints"][0], p1_lps, atol=1e-9)
        assert np.allclose(res_inv["transformedPoints"][1], p2_lps, atol=1e-9)
        assert np.allclose(res_inv["sourceToTargetMatrix"], res_order_ab["sourceToTargetMatrix"], atol=1e-9)
        assert np.allclose(res_inv["targetToSourceMatrix"], res_order_ab["targetToSourceMatrix"], atol=1e-9)
        assert lps_to_ras(out_ab[0]) == pytest.approx([-3.0, 12.0, 4.0], abs=1e-9)

    def test_rejects_missing_cross_frame_transform(self) -> None:
        with pytest.raises(SpatialTransformError) as exc_info:
            run_spatial_transform_point_operation(
                {
                    "schemaVersion": 1,
                    "points": [[1.0, 2.0, 3.0]],
                    "sourceFrameId": "frame-a",
                    "targetFrameId": "frame-b",
                    "unit": "mm",
                    "coordinateSystem": "LPS",
                    "direction": "source-to-target",
                    "transforms": [],
                }
            )
        assert exc_info.value.code == "SPATIAL_MISMATCH"
        assert exc_info.value.details is not None
        assert exc_info.value.details["reason"] == "MISSING_CROSS_FRAME_TRANSFORM"

    def test_rejects_singular_transform_matrix(self) -> None:
        singular = [
            1.0, 0.0, 0.0, 0.0,
            0.0, 0.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ]
        with pytest.raises(SpatialTransformError) as exc_info:
            run_spatial_transform_point_operation(
                {
                    "schemaVersion": 1,
                    "points": [[1.0, 2.0, 3.0]],
                    "sourceFrameId": "frame-a",
                    "targetFrameId": "frame-b",
                    "transforms": [{"kind": "affine4x4", "matrix": singular}],
                }
            )
        assert exc_info.value.code == "INVALID_ARGUMENT"

    def test_same_frame_identity_succeeds(self) -> None:
        res = run_spatial_transform_point_operation(
            {
                "schemaVersion": 1,
                "points": [[10.5, -20.25, 33.75]],
                "sourceFrameId": "frame-same",
                "targetFrameId": "frame-same",
                "transforms": [],
            }
        )
        assert res["transformedPoints"] == [[10.5, -20.25, 33.75]]
        assert res["maxInverseErrorMm"] == 0.0
        assert res["inverseVerified"] is True


class TestSpatialResampleVolume:
    def test_anisotropic_oblique_volume_linear_bspline_nearest_and_outside_padding(
        self, tmp_path: pathlib.Path
    ) -> None:
        # Source: anisotropic oblique 30 deg rotated grid (spacing 0.5 x 0.75 x 2.0 mm)
        src_grid = _make_grid(
            frame_id="frame-phantom",
            dims=(24, 20, 12),
            spacing=(0.5, 0.75, 2.0),
            origin=(-10.0, -15.0, -8.0),
            rot_z_deg=30.0,
            dtype="float32",
        )
        nx, ny, nz = src_grid["dimensionsXYZ"]
        # Exact linear ramp in LPS physical coordinates: I(x,y,z) = 100 + 2*x + 3*y + 4*z
        vol = np.zeros((nz, ny, nx), dtype=np.float32)
        for z in range(nz):
            for y in range(ny):
                for x in range(nx):
                    wx, wy, wz = voxel_to_world_lps(src_grid, [float(x), float(y), float(z)])
                    vol[z, y, x] = 100.0 + 2.0 * wx + 3.0 * wy + 4.0 * wz

        vol_path = tmp_path / "src-vol.raw"
        vol.astype("<f4").tofile(vol_path)

        # Target: axis-aligned isotropic 1.0 x 1.0 x 1.0 mm grid extending slightly outside source FOV
        tgt_grid = _make_grid(
            frame_id="frame-phantom",
            dims=(18, 18, 22),
            spacing=(1.0, 1.0, 1.0),
            origin=(-14.0, -14.0, -6.0),
            rot_z_deg=0.0,
            dtype="float32",
        )

        for interp in ("linear", "bspline", "nearest"):
            out_dir = tmp_path / f"out-{interp}"
            res = run_spatial_resample_operation(
                {
                    "schemaVersion": 1,
                    "sourceKind": "volume",
                    "sourceGrid": src_grid,
                    "targetGrid": tgt_grid,
                    "interpolation": interp,
                    "outsideValue": -1024.0,
                    "toleranceMm": 1e-4,
                    "volume": {
                        "volumeBinaryPath": str(vol_path),
                        "regularGrid": src_grid,
                        "intensityUnit": "HU",
                    },
                    "outputDir": str(out_dir),
                    "allowedInputRoot": str(tmp_path),
                    "allowedOutputRoot": str(out_dir),
                }
            )
            assert res["status"] == "ok"
            assert res["interpolation"] == interp
            assert res["outsideValue"] == -1024.0
            assert res["outsideVoxelCount"] > 0

            staged = np.fromfile(out_dir / res["stagedVolumeFileName"], dtype="<f4").reshape((22, 18, 18))

            # Independent SimpleITK reference verification
            sitk_src = sitk.GetImageFromArray(vol)
            mat_src = np.asarray(src_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
            src_sp = tuple(float(np.linalg.norm(mat_src[:3, i])) for i in range(3))
            src_dir = tuple(float(v) for v in np.column_stack([mat_src[:3, i] / src_sp[i] for i in range(3)]).reshape(9))
            sitk_src.SetOrigin(tuple(float(v) for v in mat_src[:3, 3]))
            sitk_src.SetSpacing(src_sp)
            sitk_src.SetDirection(src_dir)

            sitk_ref = sitk.Image(18, 18, 22, sitk.sitkUInt8)
            sitk_ref.SetOrigin((-14.0, -14.0, -6.0))
            sitk_ref.SetSpacing((1.0, 1.0, 1.0))
            sitk_ref.SetDirection((1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0))
            sitk_interp = {
                "linear": sitk.sitkLinear,
                "bspline": sitk.sitkBSpline,
                "nearest": sitk.sitkNearestNeighbor,
            }[interp]
            ref_out = sitk.GetArrayFromImage(
                sitk.Resample(sitk_src, sitk_ref, sitk.Transform(), sitk_interp, -1024.0, sitk.sitkFloat32)
            )
            assert np.array_equal(staged, ref_out)

            # Check interior analytical ramp accuracy for linear and bspline
            if interp in ("linear", "bspline"):
                inv_src = invert_affine_4x4(mat_src)
                margin = 1.0 if interp == "linear" else 3.0
                tol = 1e-4 if interp == "linear" else 0.05
                checked_interior = 0
                for tz in range(2, 20):
                    for ty in range(2, 16):
                        for tx in range(2, 16):
                            pt_lps = voxel_to_world_lps(tgt_grid, [float(tx), float(ty), float(tz)])
                            src_idx = (inv_src @ np.array([*pt_lps, 1.0]))[:3]
                            if (
                                margin <= src_idx[0] <= nx - 1 - margin
                                and margin <= src_idx[1] <= ny - 1 - margin
                                and margin <= src_idx[2] <= nz - 1 - margin
                            ):
                                expected_hu = 100.0 + 2.0 * pt_lps[0] + 3.0 * pt_lps[1] + 4.0 * pt_lps[2]
                                assert staged[tz, ty, tx] == pytest.approx(expected_hu, abs=tol)
                                checked_interior += 1
                assert checked_interior > 50

            # Check outside corner got exact outsideValue (-1024.0)
            assert staged[0, 0, 0] == pytest.approx(-1024.0, abs=1e-6)

    def test_cross_frame_volume_resample_forward_vs_pullback_equivalence(
        self, tmp_path: pathlib.Path
    ) -> None:
        src_grid = _make_grid(
            frame_id="frame-a",
            dims=(12, 12, 10),
            spacing=(1.0, 1.0, 2.0),
            origin=(0.0, 0.0, 0.0),
            dtype="int16",
        )
        # Put a hot spot at voxel (4, 5, 3) -> LPS (4.0, 5.0, 6.0)
        vol = np.full((10, 12, 12), -1000, dtype=np.int16)
        vol[3, 5, 4] = 500
        vol_path = tmp_path / "hot.raw"
        vol.astype("<i2").tofile(vol_path)

        tgt_grid = _make_grid(
            frame_id="frame-b",
            dims=(20, 20, 20),
            spacing=(1.0, 1.0, 1.0),
            origin=(0.0, 0.0, 0.0),
            dtype="int16",
        )

        # Missing cross-frame transform MUST be rejected
        with pytest.raises(SpatialTransformError) as exc_info:
            run_spatial_resample_operation(
                {
                    "schemaVersion": 1,
                    "sourceKind": "volume",
                    "sourceGrid": src_grid,
                    "targetGrid": tgt_grid,
                    "interpolation": "nearest",
                    "outsideValue": -1024,
                    "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": src_grid},
                    "outputDir": str(tmp_path / "fail"),
                    "allowedInputRoot": str(tmp_path),
                    "allowedOutputRoot": str(tmp_path / "fail"),
                }
            )
        assert exc_info.value.code == "SPATIAL_MISMATCH"
        assert exc_info.value.details["reason"] == "MISSING_CROSS_FRAME_TRANSFORM"

        # Explicit source-to-target shift (+3, +2, +4) -> hot spot moves from (4,5,6) to (7,7,10)!
        fwd_mat = _translation_matrix(3.0, 2.0, 4.0)
        pullback_mat = _translation_matrix(-3.0, -2.0, -4.0)

        out_fwd_dir = tmp_path / "out-fwd"
        res_fwd = run_spatial_resample_operation(
            {
                "schemaVersion": 1,
                "sourceKind": "volume",
                "sourceGrid": src_grid,
                "targetGrid": tgt_grid,
                "transform": {
                    "direction": "source-to-target",
                    "transforms": [{"kind": "affine4x4", "matrix": fwd_mat}],
                },
                "interpolation": "nearest",
                "outsideValue": -1024,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": src_grid},
                "outputDir": str(out_fwd_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_fwd_dir),
            }
        )

        out_pb_dir = tmp_path / "out-pb"
        res_pb = run_spatial_resample_operation(
            {
                "schemaVersion": 1,
                "sourceKind": "volume",
                "sourceGrid": src_grid,
                "targetGrid": tgt_grid,
                "transform": {
                    "direction": "target-to-source",
                    "transforms": [{"kind": "affine4x4", "matrix": pullback_mat}],
                },
                "interpolation": "nearest",
                "outsideValue": -1024,
                "volume": {"volumeBinaryPath": str(vol_path), "regularGrid": src_grid},
                "outputDir": str(out_pb_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_pb_dir),
            }
        )

        # Forward and pullback representations produce bit-for-bit identical output!
        assert res_fwd["stagedVolumeSha256"] == res_pb["stagedVolumeSha256"]
        arr_fwd = np.fromfile(out_fwd_dir / res_fwd["stagedVolumeFileName"], dtype="<i2").reshape((20, 20, 20))
        assert arr_fwd[10, 7, 7] == 500
        assert arr_fwd[6, 5, 4] == -1000

    def test_variable_slice_rescale_uint16_ct_and_fractional_slope_reject_integer_clamping(
        self, tmp_path: pathlib.Path
    ) -> None:
        # 1. Variable per-slice sliceRescale on uint16 CT (raw >= 0, calibrated HU < 0 and fractional!)
        src_grid = _make_grid(
            frame_id="frame-cal",
            dims=(8, 8, 6),
            spacing=(1.0, 1.0, 1.0),
            origin=(0.0, 0.0, 0.0),
            dtype="uint16",
        )
        raw_u16 = np.full((6, 8, 8), 1000, dtype=np.uint16)
        raw_u16[3:, :, :] = 1200
        vol_path = tmp_path / "u16-ct.raw"
        raw_u16.astype("<u2").tofile(vol_path)

        slice_rescale = [
            {"zIndex": z, "slope": 1.0 if z < 3 else 1.25, "intercept": -1024.0 if z < 3 else -1000.0}
            for z in range(6)
        ]
        # Calibrated HU: z=0..2 -> 1000*1.0 - 1024 = -24.0 HU; z=3..5 -> 1200*1.25 - 1000 = +500.0 HU
        tgt_f32 = _make_grid(
            frame_id="frame-cal",
            dims=(8, 8, 6),
            spacing=(1.0, 1.0, 1.0),
            origin=(0.0, 0.0, 0.0),
            dtype="float32",
        )
        out_f32_dir = tmp_path / "cal-f32"
        res_f32 = run_spatial_resample_operation(
            {
                "schemaVersion": 1,
                "sourceKind": "volume",
                "sourceGrid": src_grid,
                "targetGrid": tgt_f32,
                "interpolation": "linear",
                "outsideValue": -1024.0,
                "volume": {
                    "volumeBinaryPath": str(vol_path),
                    "regularGrid": src_grid,
                    "sliceRescale": slice_rescale,
                    "intensityUnit": "HU",
                },
                "outputDir": str(out_f32_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_f32_dir),
            }
        )
        arr_f32 = np.fromfile(out_f32_dir / res_f32["stagedVolumeFileName"], dtype="<f4").reshape((6, 8, 8))
        assert arr_f32[1, 4, 4] == pytest.approx(-24.0, abs=1e-4)
        assert arr_f32[4, 4, 4] == pytest.approx(500.0, abs=1e-4)

        # 2. Explicit uint16 targetGrid with negative outsideValue (-1024) MUST fail (no silent clamp!)
        tgt_u16 = _make_grid(
            frame_id="frame-cal",
            dims=(8, 8, 6),
            spacing=(1.0, 1.0, 1.0),
            origin=(0.0, 0.0, 0.0),
            dtype="uint16",
        )
        with pytest.raises(SpatialTransformError) as exc_outside:
            run_spatial_resample_operation(
                {
                    "schemaVersion": 1,
                    "sourceKind": "volume",
                    "sourceGrid": src_grid,
                    "targetGrid": tgt_u16,
                    "interpolation": "linear",
                    "outsideValue": -1024.0,
                    "volume": {
                        "volumeBinaryPath": str(vol_path),
                        "regularGrid": src_grid,
                        "sliceRescale": slice_rescale,
                        "intensityUnit": "HU",
                    },
                    "outputDir": str(tmp_path / "fail-u16-outside"),
                    "allowedInputRoot": str(tmp_path),
                    "allowedOutputRoot": str(tmp_path / "fail-u16-outside"),
                }
            )
        assert exc_outside.value.code == "INVALID_ARGUMENT"
        assert exc_outside.value.details["reason"] == "OUTSIDE_VALUE_OUT_OF_DTYPE_RANGE"

        # 3. Explicit uint8 targetGrid with outsideValue=0 MUST fail when calibrated values overflow [0, 255]!
        tgt_u8 = _make_grid(
            frame_id="frame-cal",
            dims=(8, 8, 6),
            spacing=(1.0, 1.0, 1.0),
            origin=(0.0, 0.0, 0.0),
            dtype="uint8",
        )
        with pytest.raises(SpatialTransformError) as exc_range:
            run_spatial_resample_operation(
                {
                    "schemaVersion": 1,
                    "sourceKind": "volume",
                    "sourceGrid": src_grid,
                    "targetGrid": tgt_u8,
                    "interpolation": "linear",
                    "outsideValue": 0.0,
                    "volume": {
                        "volumeBinaryPath": str(vol_path),
                        "regularGrid": src_grid,
                        "sliceRescale": slice_rescale,
                        "intensityUnit": "HU",
                    },
                    "outputDir": str(tmp_path / "fail-u8-range"),
                    "allowedInputRoot": str(tmp_path),
                    "allowedOutputRoot": str(tmp_path / "fail-u8-range"),
                }
            )
        assert exc_range.value.code == "INVALID_ARGUMENT"
        assert exc_range.value.details["reason"] == "RESAMPLED_VALUES_OUT_OF_DTYPE_RANGE"

        # 4. Fractional scl_slope NIfTI-style volume resampled into float32 preserves fractional values
        raw_i16 = np.full((6, 8, 8), 125, dtype=np.int16)
        nifti_path = tmp_path / "frac-i16.raw"
        raw_i16.astype("<i2").tofile(nifti_path)
        src_i16_grid = _make_grid(
            frame_id="frame-frac",
            dims=(8, 8, 6),
            spacing=(1.0, 1.0, 1.0),
            dtype="int16",
        )
        tgt_frac_f32 = _make_grid(
            frame_id="frame-frac",
            dims=(8, 8, 6),
            spacing=(1.0, 1.0, 1.0),
            dtype="float32",
        )
        out_frac_dir = tmp_path / "frac-f32"
        res_frac = run_spatial_resample_operation(
            {
                "schemaVersion": 1,
                "sourceKind": "volume",
                "sourceGrid": src_i16_grid,
                "targetGrid": tgt_frac_f32,
                "interpolation": "linear",
                "outsideValue": 0.0,
                "volume": {
                    "volumeBinaryPath": str(nifti_path),
                    "regularGrid": src_i16_grid,
                    "rescaleSlope": 0.01,
                    "rescaleIntercept": -5.5,
                },
                "outputDir": str(out_frac_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_frac_dir),
            }
        )
        arr_frac = np.fromfile(out_frac_dir / res_frac["stagedVolumeFileName"], dtype="<f4").reshape((6, 8, 8))
        # 125 * 0.01 - 5.5 = -4.25 exactly!
        assert arr_frac[2, 3, 4] == pytest.approx(-4.25, abs=1e-5)


class TestSpatialResampleSegmentation:
    def test_overlapping_masks_nearest_preserves_overlaps_labels_and_rejects_linear(
        self, tmp_path: pathlib.Path
    ) -> None:
        # Source: anisotropic 0.5 x 0.75 x 2.0 mm grid (dims 20 x 16 x 10)
        src_grid = _make_grid(
            frame_id="frame-seg",
            dims=(20, 16, 10),
            spacing=(0.5, 0.75, 2.0),
            origin=(0.0, 0.0, 0.0),
            dtype="uint8",
        )
        # Liver block: x in [2, 16), y in [2, 14), z in [2, 8)
        mask_liver = np.zeros((10, 16, 20), dtype=np.uint8)
        mask_liver[2:8, 2:14, 2:16] = 1
        # Overlapping Tumor block strictly inside Liver: x in [6, 12), y in [5, 11), z in [3, 7)
        mask_tumor = np.zeros((10, 16, 20), dtype=np.uint8)
        mask_tumor[3:7, 5:11, 6:12] = 1
        # Empty segment (must still be preserved in full output label set!)
        mask_empty = np.zeros((10, 16, 20), dtype=np.uint8)

        segs_input = []
        raw_masks = {"seg-1-liver": mask_liver, "seg-2-tumor": mask_tumor, "seg-3-empty": mask_empty}
        for num, seg_id, label, m in [
            (1, "seg-1-liver", "Liver", mask_liver),
            (2, "seg-2-tumor", "Tumor", mask_tumor),
            (3, "seg-3-empty", "Empty_Vessel", mask_empty),
        ]:
            _, lsha = compute_slice_digests_and_logical_sha256(m)
            manifest, payload_bytes = encode_mask_checkpoint(
                m,
                reference_grid=src_grid,
                segment_number=num,
                segment_label=label,
                precomputed_logical_mask_sha256=lsha,
            )
            ckpt_path: str | None = None
            if not manifest["empty"]:
                p = tmp_path / f"{seg_id}.d05.zst"
                p.write_bytes(payload_bytes)
                ckpt_path = str(p)
            segs_input.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": num,
                    "label": label,
                    "description": f"Test {label}",
                    "segmentedPropertyCategory": {
                        "codeValue": "123037004",
                        "codingSchemeDesignator": "SCT",
                        "codeMeaning": "Anatomical Structure",
                    },
                    "checkpointAssetId": f"asset-{seg_id}" if ckpt_path else None,
                    "checkpointPayloadPath": ckpt_path,
                    "checkpointManifest": manifest,
                    "sourceLogicalMaskSha256": lsha,
                }
            )

        # Target: isotropic 1.0 x 1.0 x 1.0 mm grid
        tgt_grid = _make_grid(
            frame_id="frame-seg",
            dims=(12, 14, 22),
            spacing=(1.0, 1.0, 1.0),
            origin=(0.0, 0.0, 0.0),
            dtype="uint8",
        )

        # 1. Reject non-label-preserving linear & bspline interpolation on binary mask!
        for bad_interp in ("linear", "bspline"):
            with pytest.raises(SpatialTransformError) as exc_info:
                run_spatial_resample_operation(
                    {
                        "schemaVersion": 1,
                        "sourceKind": "segmentation",
                        "sourceGrid": src_grid,
                        "targetGrid": tgt_grid,
                        "interpolation": bad_interp,
                        "outsideValue": 0,
                        "segments": segs_input,
                        "outputDir": str(tmp_path / f"bad-{bad_interp}"),
                        "allowedInputRoot": str(tmp_path),
                        "allowedOutputRoot": str(tmp_path / f"bad-{bad_interp}"),
                    }
                )
            assert exc_info.value.code == "INVALID_ARGUMENT"
            assert exc_info.value.details["reason"] == "NON_LABEL_PRESERVING_INTERPOLATION_FOR_MASK"

        # 2. Reject non-zero outsideValue on binary mask!
        with pytest.raises(SpatialTransformError) as exc_info:
            run_spatial_resample_operation(
                {
                    "schemaVersion": 1,
                    "sourceKind": "segmentation",
                    "sourceGrid": src_grid,
                    "targetGrid": tgt_grid,
                    "interpolation": "nearest",
                    "outsideValue": -1024,
                    "segments": segs_input,
                    "outputDir": str(tmp_path / "bad-outside"),
                    "allowedInputRoot": str(tmp_path),
                    "allowedOutputRoot": str(tmp_path / "bad-outside"),
                }
            )
        assert exc_info.value.code == "INVALID_ARGUMENT"
        assert exc_info.value.details["reason"] == "NON_ZERO_OUTSIDE_VALUE_FOR_BINARY_MASK"

        # 3. Execute valid nearest-neighbor binary segmentation resampling!
        out_dir = tmp_path / "seg-out"
        res = run_spatial_resample_operation(
            {
                "schemaVersion": 1,
                "sourceKind": "segmentation",
                "sourceGrid": src_grid,
                "targetGrid": tgt_grid,
                "interpolation": "nearest",
                "outsideValue": 0,
                "segments": segs_input,
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
            }
        )
        assert res["status"] == "ok"
        assert res["segmentCount"] == 3
        assert [s["segmentId"] for s in res["segments"]] == [
            "seg-1-liver",
            "seg-2-tumor",
            "seg-3-empty",
        ]
        assert [s["label"] for s in res["segments"]] == ["Liver", "Tumor", "Empty_Vessel"]

        # Verify bit-for-bit equality against independent full-volume SimpleITK.Resample!
        ref_img = sitk.Image(12, 14, 22, sitk.sitkUInt8)
        ref_img.SetOrigin((0.0, 0.0, 0.0))
        ref_img.SetSpacing((1.0, 1.0, 1.0))

        for seg_out in res["segments"]:
            sid = seg_out["segmentId"]
            assert seg_out["segmentedPropertyCategory"]["codeValue"] == "123037004"
            src_full = sitk.GetImageFromArray(raw_masks[sid])
            src_full.SetOrigin((0.0, 0.0, 0.0))
            src_full.SetSpacing((0.5, 0.75, 2.0))
            expected_arr = sitk.GetArrayFromImage(
                sitk.Resample(src_full, ref_img, sitk.Transform(), sitk.sitkNearestNeighbor, 0, sitk.sitkUInt8)
            )
            if seg_out["checkpointIndex"]["empty"]:
                assert int(np.count_nonzero(expected_arr)) == 0
                assert seg_out["voxelCount"] == 0
                assert seg_out["stagedCheckpointFileName"] is None
            else:
                ckpt_bytes = (out_dir / seg_out["stagedCheckpointFileName"]).read_bytes()
                reader = MaskCheckpointReader(seg_out["checkpointIndex"], ckpt_bytes)
                decoded = reader.decode_full_mask()
                assert np.array_equal(decoded, expected_arr)
                assert seg_out["voxelCount"] == int(np.count_nonzero(expected_arr))

        # Verify overlap preservation between Liver & Tumor!
        liver_tumor_ov = [
            ov for ov in res["overlapSummary"]
            if ov["segmentIds"] == ["seg-1-liver", "seg-2-tumor"]
        ]
        assert len(liver_tumor_ov) == 1
        assert liver_tumor_ov[0]["overlapVoxelCount"] == res["segments"][1]["voxelCount"]
        assert liver_tumor_ov[0]["relation"] == "a_contains_b"

    def test_protocol_dispatch_and_no_path_leak(self, tmp_path: pathlib.Path) -> None:
        resp, should_exit = handle_message(
            {
                "schemaVersion": 1,
                "id": "tx-1",
                "type": "operation",
                "operation": "spatial.transformPoint",
                "payload": {
                    "schemaVersion": 1,
                    "points": [[1.0, 2.0, 3.0]],
                    "sourceFrameId": "frame-x",
                    "targetFrameId": "frame-y",
                    "transforms": [],
                },
            }
        )
        assert should_exit is False
        assert resp["ok"] is False
        assert resp["error"]["code"] == "SPATIAL_MISMATCH"
        assert str(tmp_path) not in resp["error"]["message"]


class TestRealCrlmResampleParity:
    def test_crlm_ct_1005_anisotropic_to_isotropic_1mm_resample(
        self, tmp_path: pathlib.Path
    ) -> None:
        crlm_dir = _find_crlm_data_dir()
        if crlm_dir is None:
            pytest.skip("Local .scratch/data/tcia-crlm dataset not present.")

        ct_out = tmp_path / "ct-decoded"
        ct_res = run_dicom_decode_ct_operation(
            {
                "schemaVersion": 1,
                "ctDir": str(crlm_dir / "ct"),
                "outputDir": str(ct_out),
                "allowedInputRoot": str(crlm_dir),
                "allowedOutputRoot": str(ct_out),
            }
        )
        src_grid = ct_res["regularGrid"]

        seg_files = sorted((crlm_dir / "seg").glob("*.dcm"))
        assert len(seg_files) >= 1
        seg_out = tmp_path / "seg-decoded"
        seg_res = run_seg_import_operation(
            {
                "schemaVersion": 1,
                "segFile": str(seg_files[0]),
                "outputDir": str(seg_out),
                "allowedInputRoot": str(crlm_dir),
                "allowedOutputRoot": str(seg_out),
                "targetCt": {
                    "studyInstanceUid": ct_res["studyInstanceUid"],
                    "seriesInstanceUid": ct_res["seriesInstanceUid"],
                    "frameOfReferenceUid": ct_res["frameOfReferenceUid"],
                    "regularGrid": src_grid,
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
            }
        )

        # Build an isotropic 1.0 x 1.0 x 1.0 mm target grid tightly covering the CRLM Liver+Tumor bounding region
        mat = np.asarray(src_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
        src_sp = [float(np.linalg.norm(mat[:3, i])) for i in range(3)]
        # Verify CRLM-CT-1005 is genuinely anisotropic (Z spacing 1.5 mm vs in-plane ~0.771 mm)
        assert src_sp[2] > src_sp[0] * 1.5

        # Compute physical bounding box of all non-empty segments in LPS
        liver_seg = seg_res["segments"][0]
        assert liver_seg["bboxIjk"] is not None
        x0, x1, y0, y1, z0, z1 = liver_seg["bboxIjk"]
        p_min = voxel_to_world_lps(src_grid, [float(x0), float(y0), float(z0)])
        p_max = voxel_to_world_lps(src_grid, [float(x1 - 1), float(y1 - 1), float(z1 - 1)])
        lo = [min(p_min[i], p_max[i]) - 4.0 for i in range(3)]
        hi = [max(p_min[i], p_max[i]) + 4.0 for i in range(3)]
        iso_dims = (
            int(math.ceil(hi[0] - lo[0])) + 1,
            int(math.ceil(hi[1] - lo[1])) + 1,
            int(math.ceil(hi[2] - lo[2])) + 1,
        )
        iso_grid = _make_grid(
            frame_id=src_grid["spatial"]["frameId"],
            dims=iso_dims,
            spacing=(1.0, 1.0, 1.0),
            origin=(lo[0], lo[1], lo[2]),
            dtype="uint8",
        )
        iso_grid["spatial"]["dicomFrameOfReferenceUID"] = src_grid["spatial"]["dicomFrameOfReferenceUID"]

        # Resample all CRLM segments onto 1.0 x 1.0 x 1.0 mm isotropic grid
        worker_segs = [
            {
                "segmentId": s["segmentId"],
                "segmentNumber": s["segmentNumber"],
                "label": s["label"],
                "checkpointAssetId": f"asset-{s['segmentId']}" if s["stagedCheckpointFileName"] else None,
                "checkpointPayloadPath": str(seg_out / s["stagedCheckpointFileName"])
                if s["stagedCheckpointFileName"]
                else None,
                "checkpointManifest": s["checkpointIndex"],
                "sourceLogicalMaskSha256": s["logicalMaskSha256"],
            }
            for s in seg_res["segments"]
        ]

        res_seg_dir = tmp_path / "crlm-iso-seg"
        res_seg = run_spatial_resample_operation(
            {
                "schemaVersion": 1,
                "sourceKind": "segmentation",
                "sourceGrid": src_grid,
                "targetGrid": iso_grid,
                "interpolation": "nearest",
                "outsideValue": 0,
                "segments": worker_segs,
                "outputDir": str(res_seg_dir),
                "allowedInputRoot": str(seg_out),
                "allowedOutputRoot": str(res_seg_dir),
            }
        )
        assert res_seg["status"] == "ok"
        assert res_seg["segmentCount"] == seg_res["segmentCount"]

        # Verify liver physical volume conservation under anisotropic -> 1mm isotropic resampling (< 1% discretization drift)
        orig_liver_ml = liver_seg["volumeMl"]
        iso_liver_ml = res_seg["segments"][0]["volumeMl"]
        rel_err = abs(iso_liver_ml - orig_liver_ml) / orig_liver_ml
        assert rel_err < 0.01, f"CRLM Liver volume drift too high: orig={orig_liver_ml} mL vs iso={iso_liver_ml} mL"

        # Verify overlapping segments on CRLM-CT-1005 remain overlapping after isotropic resampling!
        orig_overlaps = {
            tuple(ov["segmentIds"]): ov["overlapVoxelCount"]
            for ov in seg_res["overlapSummary"]
            if ov["overlapVoxelCount"] > 0
        }
        iso_overlaps = {
            tuple(ov["segmentIds"]): ov["overlapVoxelCount"]
            for ov in res_seg["overlapSummary"]
            if ov["overlapVoxelCount"] > 0
        }
        assert len(orig_overlaps) > 0
        for pair_key in orig_overlaps:
            assert pair_key in iso_overlaps and iso_overlaps[pair_key] > 0
