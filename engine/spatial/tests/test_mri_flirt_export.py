from __future__ import annotations

import gzip
import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from medical_spatial_engine.flirt_registration import (
    FlirtRegistrationError,
    convert_flirt_to_lps,
    parse_flirt_matrix_text,
    rotate_bvecs_by_registration,
    run_spatial_import_flirt_operation,
)
from medical_spatial_engine.nifti_io import (
    NiftiIoError,
    compute_nifti_intensity_calibration,
    decode_nifti_volume,
    export_nifti_volume,
    inspect_nifti_header,
    write_nifti_file,
)
from medical_spatial_engine.observation import (
    run_image_sample_operation,
    run_image_slice_operation,
)
from medical_spatial_engine.protocol import handle_message


def _make_oblique_rotation(rx_deg: float, ry_deg: float, rz_deg: float) -> np.ndarray:
    rx, ry, rz = math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], dtype=np.float64)
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], dtype=np.float64)
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], dtype=np.float64)
    return Rz @ Ry @ Rx


def _make_lps_affine(
    *,
    handedness: str,
    spacing: tuple[float, float, float],
    rotation_deg: tuple[float, float, float],
    origin_lps: tuple[float, float, float],
) -> np.ndarray:
    """
    Build an oblique anisotropic LPS affine whose NIfTI RAS+ linear submatrix has the
    requested handedness:
      - radiological: det(M_ras[:3,:3]) < 0
      - neurological: det(M_ras[:3,:3]) > 0
    Note: diag(-1, -1, 1) has det = +1, so det(M_lps[:3,:3]) == det(M_ras[:3,:3]).
    """
    R = _make_oblique_rotation(*rotation_deg)
    sx, sy, sz = spacing
    sign_x = -1.0 if handedness == "radiological" else 1.0
    S = np.diag([sign_x * sx, sy, sz])
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R @ S
    M[:3, 3] = np.array(origin_lps, dtype=np.float64)
    return M


def _make_regular_grid(
    dims_xyz: tuple[int, int, int],
    affine_lps: np.ndarray,
    *,
    frame_id: str,
    dtype: str = "float32",
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "spatial": {
            "schemaVersion": 1,
            "kind": "patient",
            "frameId": frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [int(dims_xyz[0]), int(dims_xyz[1]), int(dims_xyz[2])],
        "voxelToWorld": [float(v) for v in affine_lps.reshape(16)],
        "storageOrder": "x-fastest",
        "dtype": dtype,
    }


# ---------------------------------------------------------------------------
# Stage 1: NIfTI MRI Header Calibration, Robust Windowing, Oblique/Shear, 4D Guard
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("nifti_version", [1, 2])
def test_nifti_cal_minmax_and_robust_center50_windowing(
    tmp_path: Path, nifti_version: int
) -> None:
    dims = (16, 16, 12)
    affine_lps = _make_lps_affine(
        handedness="radiological",
        spacing=(1.0, 1.0, 1.5),
        rotation_deg=(5.0, -7.0, 12.0),
        origin_lps=(-40.0, -50.0, 20.0),
    )
    # Simulate T1 MRI: outer air = 0.0, central brain parenchyma = 120..580, bright outlier = 5000
    vol = np.zeros((dims[2], dims[1], dims[0]), dtype=np.float32)
    vol[2:10, 3:13, 3:13] = np.linspace(120.0, 580.0, 8 * 10 * 10, dtype=np.float32).reshape(
        (8, 10, 10)
    )
    vol[6, 8, 8] = 5000.0  # outlier should be ignored by 2%-98% robust percentiles

    # Case A: explicit cal_min / cal_max present in NIfTI header
    affine_ras = np.diag([-1.0, -1.0, 1.0, 1.0]) @ affine_lps
    path_cal = tmp_path / f"t1_cal_v{nifti_version}.nii.gz"
    write_nifti_file(
        path_cal,
        vol,
        affine_ras,
        nifti_version=nifti_version,
        compress=True,
        cal_min=50.0,
        cal_max=650.0,
    )
    header = inspect_nifti_header(path_cal)
    assert header["valid"] is True
    assert header["calibration"]["calMin"] == pytest.approx(50.0, abs=1e-4)
    assert header["calibration"]["calMax"] == pytest.approx(650.0, abs=1e-4)
    assert header["calibration"]["hasObliqueOrientation"] is True
    assert header["calibration"]["obliqueAngleDeg"] > 5.0
    assert header["calibration"]["isSheared"] is False
    assert header["calibration"]["maxShearCosine"] < 1e-4

    out_cal_dir = tmp_path / f"out_cal_v{nifti_version}"
    out_cal_dir.mkdir(parents=True, exist_ok=True)
    decoded_cal = decode_nifti_volume(path_cal, out_cal_dir)
    dw_cal = decoded_cal["displayWindow"]
    assert dw_cal["source"] == "cal_minmax"
    assert dw_cal["calMin"] == pytest.approx(50.0, abs=1e-4)
    assert dw_cal["calMax"] == pytest.approx(650.0, abs=1e-4)
    assert dw_cal["recommendedWindowWidth"] == pytest.approx(600.0, abs=1e-4)
    assert dw_cal["recommendedWindowLevel"] == pytest.approx(350.0, abs=1e-4)
    # Robust bounds should reject the 5000 outlier
    assert dw_cal["robustMax"] < 700.0

    # Case B: cal_min == cal_max == 0 -> center-50% 2%-98% robust windowing
    path_robust = tmp_path / f"t1_robust_v{nifti_version}.nii.gz"
    write_nifti_file(
        path_robust,
        vol,
        affine_ras,
        nifti_version=nifti_version,
        compress=True,
        cal_min=0.0,
        cal_max=0.0,
    )
    out_rob_dir = tmp_path / f"out_robust_v{nifti_version}"
    out_rob_dir.mkdir(parents=True, exist_ok=True)
    decoded_robust = decode_nifti_volume(path_robust, out_rob_dir)
    dw_rob = decoded_robust["displayWindow"]
    assert dw_rob["source"] == "robust_center50_p2_p98"
    assert dw_rob["calMin"] is None
    assert dw_rob["calMax"] is None
    assert dw_rob["robustMin"] >= 100.0
    assert dw_rob["robustMax"] <= 600.0
    assert dw_rob["recommendedWindowWidth"] == pytest.approx(
        dw_rob["robustMax"] - dw_rob["robustMin"], abs=1e-4
    )
    assert dw_rob["recommendedWindowLevel"] == pytest.approx(
        0.5 * (dw_rob["robustMax"] + dw_rob["robustMin"]), abs=1e-4
    )
    # Case C: NiiVue bogus cal_min=0, cal_max=255 on non-uint8 (float32) MUST be ignored
    path_bogus_cal = tmp_path / f"t1_bogus_u8cal_v{nifti_version}.nii.gz"
    write_nifti_file(
        path_bogus_cal,
        vol,
        affine_ras,
        nifti_version=nifti_version,
        compress=True,
        cal_min=0.0,
        cal_max=255.0,
    )
    hdr_bogus = inspect_nifti_header(path_bogus_cal)
    assert hdr_bogus["valid"] is True
    assert hdr_bogus["calibration"]["calMin"] is None
    assert hdr_bogus["calibration"]["calMax"] is None
    out_bogus_dir = tmp_path / f"out_bogus_v{nifti_version}"
    out_bogus_dir.mkdir(parents=True, exist_ok=True)
    decoded_bogus = decode_nifti_volume(path_bogus_cal, out_bogus_dir)
    assert decoded_bogus["displayWindow"]["source"] == "robust_center50_p2_p98"
    assert decoded_bogus["displayWindow"]["calMin"] is None
    assert decoded_bogus["displayWindow"]["calMax"] is None


def test_nifti_cal_0_255_still_honored_for_uint8_volumes(tmp_path: Path) -> None:
    dims = (8, 8, 8)
    affine_ras = np.eye(4, dtype=np.float64)
    vol_u8 = np.full((8, 8, 8), 100, dtype=np.uint8)
    vol_u8[2:6, 2:6, 2:6] = 200
    path_u8 = tmp_path / "u8_cal.nii.gz"
    write_nifti_file(path_u8, vol_u8, affine_ras, nifti_version=1, compress=True, cal_min=0.0, cal_max=255.0)
    hdr = inspect_nifti_header(path_u8)
    assert hdr["valid"] is True
    assert hdr["calibration"]["calMin"] == pytest.approx(0.0, abs=1e-6)
    assert hdr["calibration"]["calMax"] == pytest.approx(255.0, abs=1e-6)


def test_export_volume_nifti1_large_clinical_offset_succeeds_within_float32_tolerance(
    tmp_path: Path,
) -> None:
    dims = (16, 16, 8)
    affine_lps = _make_lps_affine(
        handedness="radiological",
        spacing=(0.75, 0.75, 1.5),
        rotation_deg=(3.0, -4.0, 6.0),
        origin_lps=(-250.123456, -310.654321, -1250.987654),
    )
    voxels = np.arange(dims[0] * dims[1] * dims[2], dtype=np.int16).reshape((dims[2], dims[1], dims[0]))
    raw_path = tmp_path / "large_offset.bin"
    raw_path.write_bytes(voxels.tobytes(order="C"))
    grid = _make_regular_grid(dims, affine_lps, frame_id="frame-large-offset", dtype="int16")
    out_dir = tmp_path / "export_large_offset"
    res = export_nifti_volume(
        {
            "schemaVersion": 1,
            "exportId": "exp-large-offset",
            "outputDir": str(out_dir),
            "compression": "gzip",
            "niftiVersion": "nifti-1",
            "grid": grid,
            "volumeBinaryPath": str(raw_path),
            "sourceVolume": {"id": "vol_large", "revision": 1},
            "approvalStatus": {
                "status": "unapproved-reference",
                "approvedHead": None,
                "isExportingApprovedHead": False,
                "notice": "Unapproved test volume.",
            },
            "provenance": {
                "workspaceId": "ws-test",
                "projectId": "proj-test",
                "actorId": "tester",
                "exportedAt": "2026-12-24T00:00:00Z",
            },
        }
    )
    assert res["status"] == "ok"
    assert res["manifest"]["niftiFile"]["verifiedCornerMaxDeltaMm"] <= 1e-3
    assert res["manifest"]["niftiFile"]["verifiedExactVoxelParity"] is True


def test_nifti_sheared_affine_diagnostics_and_fail_closed_import(tmp_path: Path) -> None:
    sheared_lps = np.array(
        [
            [1.0, 0.35, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    vol = np.ones((4, 6, 6), dtype=np.float32)
    path_sheared = tmp_path / "sheared.nii"
    write_nifti_file(
        path_sheared,
        vol,
        np.diag([-1.0, -1.0, 1.0, 1.0]) @ sheared_lps,
        nifti_version=1,
        qform_code=0,
        sform_code=1,
        compress=False,
    )

    # Header inspection succeeds and exposes shear diagnostics
    header = inspect_nifti_header(path_sheared)
    assert header["valid"] is True
    assert header["calibration"]["isSheared"] is True
    assert header["calibration"]["maxShearCosine"] > 0.25

    # Volume import fails closed (never silently resamples!)
    out_dir = tmp_path / "sheared_out"
    out_dir.mkdir(parents=True, exist_ok=True)
    with pytest.raises(NiftiIoError) as exc_info:
        decode_nifti_volume(path_sheared, out_dir)
    assert exc_info.value.code == "SPATIAL_MISMATCH"
    assert exc_info.value.details["reason"] == "AFFINE_SHEAR_EXCEEDS_TOLERANCE"


@pytest.mark.parametrize("nifti_version", [1, 2])
def test_nifti_4d_fmri_dwi_fails_closed_with_temporal_metadata(
    tmp_path: Path, nifti_version: int
) -> None:
    affine_lps = np.eye(4, dtype=np.float64)
    vol = np.zeros((4, 4, 4), dtype=np.int16)
    path_4d = tmp_path / f"fmri_4d_v{nifti_version}.nii.gz"
    write_nifti_file(
        path_4d,
        vol,
        np.diag([-1.0, -1.0, 1.0, 1.0]) @ affine_lps,
        nifti_version=nifti_version,
        compress=True,
        dim4_length=120,
        temporal_unit_code=8,  # NIFTI_UNITS_SEC
        tr_value=2.0,
    )

    # Header inspection returns structured fail-closed diagnostic
    inspected = inspect_nifti_header(path_4d)
    assert inspected["valid"] is False
    diag = inspected["diagnostic"]
    assert diag["code"] == "UNSUPPORTED_FORMAT"
    assert diag["details"]["reason"] == "NIFTI_4D_TEMPORAL_NOT_YET_ENABLED"
    assert diag["details"]["temporalLength"] == 120
    assert diag["details"]["trSeconds"] == pytest.approx(2.0, abs=1e-4)
    assert diag["details"]["temporalUnit"] == "s"
    assert len(diag["suggestions"]) >= 1

    # Volume decode raises fail-closed NiftiIoError with the exact same metadata
    out_4d = tmp_path / f"out_4d_v{nifti_version}"
    out_4d.mkdir(parents=True, exist_ok=True)
    with pytest.raises(NiftiIoError) as exc_info:
        decode_nifti_volume(path_4d, out_4d)
    err = exc_info.value
    assert err.code == "UNSUPPORTED_FORMAT"
    assert err.details["reason"] == "NIFTI_4D_TEMPORAL_NOT_YET_ENABLED"
    assert err.details["temporalLength"] == 120
    assert err.details["trSeconds"] == pytest.approx(2.0, abs=1e-4)


@pytest.mark.parametrize(
    ("dtype_str", "compression", "nifti_version"),
    [
        ("int16", "gzip", "nifti-1"),
        ("float32", "none", "nifti-1"),
        ("float32", "gzip", "nifti-2"),
    ],
)
def test_export_volume_nifti_roundtrip_exact_geometry_and_voxels(
    tmp_path: Path,
    dtype_str: str,
    compression: str,
    nifti_version: str,
) -> None:
    dims = (10, 12, 8)
    affine_lps = _make_lps_affine(
        handedness="neurological",
        spacing=(0.85, 0.9, 1.25),
        rotation_deg=(-6.0, 9.5, -14.0),
        origin_lps=(15.5, -22.25, 48.0),
    )
    rng = np.random.default_rng(42)
    if dtype_str == "int16":
        voxels = rng.integers(-500, 1500, size=(dims[2], dims[1], dims[0]), dtype=np.int16)
    else:
        voxels = rng.random((dims[2], dims[1], dims[0])).astype(np.float32) * 850.0

    raw_path = tmp_path / "src_volume.bin"
    raw_path.write_bytes(voxels.tobytes(order="C"))
    grid = _make_regular_grid(dims, affine_lps, frame_id="frame-exp-rt", dtype=dtype_str)

    out_dir = tmp_path / "export_stage"
    result = export_nifti_volume(
        {
            "schemaVersion": 1,
            "exportId": "exp-vol-test-1",
            "outputDir": str(out_dir),
            "compression": compression,
            "niftiVersion": nifti_version,
            "grid": grid,
            "volumeBinaryPath": str(raw_path),
            "sourceVolume": {"id": "vol_mri", "revision": 1},
            "approvalStatus": {
                "status": "unapproved-reference",
                "approvedHead": None,
                "isExportingApprovedHead": False,
                "notice": "Unapproved test volume.",
            },
            "provenance": {
                "workspaceId": "ws-test",
                "projectId": "proj-test",
                "actorId": "tester",
                "exportedAt": "2026-12-24T00:00:00Z",
            },
            "modality": "MR",
            "intensityUnit": "signal",
            "calMin": 20.0,
            "calMax": 820.0,
        }
    )

    assert result["status"] == "ok"
    assert result["manifest"]["niftiFile"]["verifiedExactVoxelParity"] is True
    assert result["manifest"]["niftiFile"]["verifiedCornerMaxDeltaMm"] <= 1e-4

    exported_path = out_dir / result["niftiFileName"]
    assert exported_path.exists()
    if compression == "gzip":
        assert exported_path.name.endswith(".nii.gz")
        with gzip.open(exported_path, "rb") as fh:
            assert len(fh.read(4)) == 4
    else:
        assert exported_path.name.endswith(".nii")

    # Re-import exported file and verify <= 1e-4 mm affine & bit-exact voxel parity
    reimport_dir = tmp_path / "reimported"
    reimport_dir.mkdir(parents=True, exist_ok=True)
    reimported = decode_nifti_volume(exported_path, reimport_dir)
    rt_affine = np.array(reimported["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape(4, 4)
    assert np.max(np.abs(rt_affine - affine_lps)) <= 1e-4
    reimported_bin = reimport_dir / reimported["stagedBinaryFileName"]
    reimported_arr = np.frombuffer(reimported_bin.read_bytes(), dtype=np.dtype(dtype_str)).reshape(
        (dims[2], dims[1], dims[0])
    )
    assert np.array_equal(reimported_arr, voxels)


def test_observation_non_hu_mri_slice_and_sample(tmp_path: Path) -> None:
    dims = (12, 12, 6)
    affine_lps = _make_lps_affine(
        handedness="radiological",
        spacing=(1.0, 1.0, 2.0),
        rotation_deg=(0.0, 0.0, 0.0),
        origin_lps=(0.0, 0.0, 0.0),
    )
    vol = np.zeros((dims[2], dims[1], dims[0]), dtype=np.float32)
    vol[:, 2:10, 2:10] = 0.65
    vol[3, 5, 6] = 0.875
    raw_path = tmp_path / "mri_norm.bin"
    raw_path.write_bytes(vol.tobytes(order="C"))
    grid = _make_regular_grid(dims, affine_lps, frame_id="frame-obs-mri", dtype="float32")
    dw = compute_nifti_intensity_calibration(vol)

    vol_spec = {
        "regularGrid": grid,
        "volumeBinaryPath": str(raw_path),
        "modality": "MR",
        "intensityUnit": "signal",
        "displayWindow": dw,
    }

    slice_out_dir = tmp_path / "slice_out"
    slice_out_dir.mkdir(parents=True, exist_ok=True)
    # image.slice without explicit W/L auto-uses displayWindow (never CT 400/40!)
    slice_res = run_image_slice_operation(
        {
            "schemaVersion": 1,
            "volume": vol_spec,
            "plane": "axial",
            "sliceIndex": 3,
            "outputDir": str(slice_out_dir),
        }
    )
    assert slice_res["modality"] == "MR"
    assert slice_res["intensityUnit"] == "signal"
    assert slice_res["windowSource"] == dw["source"]
    assert slice_res["windowWidth"] == pytest.approx(dw["recommendedWindowWidth"], abs=1e-4)
    assert slice_res["windowLevel"] == pytest.approx(dw["recommendedWindowLevel"], abs=1e-4)

    # image.sample returns calibratedValue + intensityUnit and hu=None (NEVER mislabeled HU)
    sample_res = run_image_sample_operation(
        {
            "schemaVersion": 1,
            "volume": vol_spec,
            "voxelsIjk": [[6, 5, 3]],
            "roiIjk": [2, 10, 2, 10, 3, 4],
        }
    )
    assert sample_res["modality"] == "MR"
    assert sample_res["intensityUnit"] == "signal"
    pt = sample_res["samples"][0]
    assert pt["calibratedValue"] == pytest.approx(0.875, abs=1e-5)
    assert pt["intensityUnit"] == "signal"
    assert pt["hu"] is None
    assert sample_res["roiStats"]["intensityUnit"] == "signal"


# ---------------------------------------------------------------------------
# Stage 3: FLIRT -> LPS Mixed-Handedness Verification (ALL 4 combinations)
# ---------------------------------------------------------------------------


def _independent_fsl_scaled_voxel_from_ijk(
    ijk: np.ndarray,
    dims_xyz: tuple[int, int, int],
    affine_lps: np.ndarray,
) -> np.ndarray:
    """
    Independent ground-truth FSL scaled-voxel forward equation (fslpy / convert_xfm):
      - Compute RAS+ affine: M_ras = diag(-1, -1, 1, 1) @ M_lps
      - Spacings: (sx, sy, sz) = column L2 norms of M_ras[:3,:3]
      - If det(M_ras[:3,:3]) > 0 (neurological): flip X voxel index i' = (nx - 1) - i
      - If det(M_ras[:3,:3]) < 0 (radiological): keep X voxel index i' = i
      - Scale by (sx, sy, sz): p_fsl = [i' * sx, j * sy, k * sz]
    """
    ras_flip = np.diag([-1.0, -1.0, 1.0, 1.0])
    m_ras = ras_flip @ affine_lps
    sx = float(np.linalg.norm(m_ras[:3, 0]))
    sy = float(np.linalg.norm(m_ras[:3, 1]))
    sz = float(np.linalg.norm(m_ras[:3, 2]))
    det = float(np.linalg.det(m_ras[:3, :3]))
    nx = dims_xyz[0]
    i, j, k = float(ijk[0]), float(ijk[1]), float(ijk[2])
    i_fsl = ((nx - 1) - i) if det > 0.0 else i
    return np.array([i_fsl * sx, j * sy, k * sz, 1.0], dtype=np.float64)


def _independent_ijk_from_fsl_scaled_voxel(
    p_fsl: np.ndarray,
    dims_xyz: tuple[int, int, int],
    affine_lps: np.ndarray,
) -> np.ndarray:
    ras_flip = np.diag([-1.0, -1.0, 1.0, 1.0])
    m_ras = ras_flip @ affine_lps
    sx = float(np.linalg.norm(m_ras[:3, 0]))
    sy = float(np.linalg.norm(m_ras[:3, 1]))
    sz = float(np.linalg.norm(m_ras[:3, 2]))
    det = float(np.linalg.det(m_ras[:3, :3]))
    nx = dims_xyz[0]
    i_fsl = float(p_fsl[0]) / sx
    j = float(p_fsl[1]) / sy
    k = float(p_fsl[2]) / sz
    i = ((nx - 1) - i_fsl) if det > 0.0 else i_fsl
    return np.array([i, j, k, 1.0], dtype=np.float64)


@pytest.mark.parametrize(
    ("moving_handedness", "fixed_handedness"),
    [
        ("radiological", "radiological"),
        ("neurological", "radiological"),
        ("radiological", "neurological"),
        ("neurological", "neurological"),
    ],
)
def test_flirt_to_lps_all_four_mixed_handedness_combinations_oblique_anisotropic(
    moving_handedness: str,
    fixed_handedness: str,
) -> None:
    dims_moving = (64, 52, 36)
    dims_fixed = (48, 56, 40)

    # Distinct oblique anisotropic T2 (moving) and T1 (fixed) grids
    m_moving_lps = _make_lps_affine(
        handedness=moving_handedness,
        spacing=(0.95, 1.15, 2.4),
        rotation_deg=(7.5, -11.0, 16.0),
        origin_lps=(-32.0, -45.0, 12.5),
    )
    m_fixed_lps = _make_lps_affine(
        handedness=fixed_handedness,
        spacing=(0.8, 0.85, 1.2),
        rotation_deg=(-4.0, 8.5, -9.0),
        origin_lps=(18.0, -28.0, -15.0),
    )

    # Independent true patient-LPS rigid+anisotropic-scale transform (det > 0 => zero L-R mirroring!)
    T_true_lps = np.eye(4, dtype=np.float64)
    T_true_lps[:3, :3] = _make_oblique_rotation(11.0, -8.0, 14.5) @ np.diag([1.03, 0.98, 1.02])
    T_true_lps[:3, 3] = np.array([6.5, -12.25, 9.75], dtype=np.float64)

    # Construct ground-truth FSL FLIRT matrix F purely from independent point pairs
    # mapped through the independent FSL scaled-voxel equations!
    basis_ijk = [
        np.array([0.0, 0.0, 0.0]),
        np.array([15.0, 0.0, 0.0]),
        np.array([0.0, 18.0, 0.0]),
        np.array([0.0, 0.0, 12.0]),
    ]
    src_fsl_cols = []
    dst_fsl_cols = []
    for ijk_m in basis_ijk:
        p_src_fsl = _independent_fsl_scaled_voxel_from_ijk(ijk_m, dims_moving, m_moving_lps)
        p_src_lps = m_moving_lps @ np.array([ijk_m[0], ijk_m[1], ijk_m[2], 1.0])
        p_dst_lps = T_true_lps @ p_src_lps
        ijk_f = np.linalg.solve(m_fixed_lps, p_dst_lps)[:3]
        p_dst_fsl = _independent_fsl_scaled_voxel_from_ijk(ijk_f, dims_fixed, m_fixed_lps)
        src_fsl_cols.append(p_src_fsl)
        dst_fsl_cols.append(p_dst_fsl)

    P_src = np.column_stack(src_fsl_cols)
    P_dst = np.column_stack(dst_fsl_cols)
    F_gt = P_dst @ np.linalg.inv(P_src)

    # Serialize as authentic 4-line whitespace FSL .mat text
    flirt_text = "\n".join(
        "  ".join(f"{F_gt[r, c]:.12f}" for c in range(4)) for r in range(4)
    )

    fixed_grid = _make_regular_grid(dims_fixed, m_fixed_lps, frame_id="frame-t1-fixed")
    moving_grid = _make_regular_grid(dims_moving, m_moving_lps, frame_id="frame-t2-moving")

    conv = convert_flirt_to_lps(
        flirt_matrix=parse_flirt_matrix_text(flirt_text),
        moving_grid=moving_grid,
        fixed_grid=fixed_grid,
    )

    assert conv["movingHandedness"] == moving_handedness
    assert conv["fixedHandedness"] == fixed_handedness
    assert conv["xAxisFlipAppliedMoving"] is (moving_handedness == "neurological")
    assert conv["xAxisFlipAppliedFixed"] is (fixed_handedness == "neurological")
    # Zero left-right brain mirroring: determinant must remain positive (matching T_true_lps)
    assert conv["determinantMovingToFixed"] > 0.0
    assert conv["matrixInverseMaxError"] <= 1e-6
    assert conv["inverseRoundTripMaxErrorMm"] <= 1e-6

    M_out = np.array(conv["movingToFixedLPS"], dtype=np.float64).reshape(4, 4)
    M_inv = np.array(conv["fixedToMovingLPS"], dtype=np.float64).reshape(4, 4)
    assert np.max(np.abs(M_inv @ M_out - np.eye(4))) <= 1e-6

    # Verify <= 1e-3 mm landmark accuracy on 25 asymmetric 3D brain landmarks (left & right hemispheres)
    rng = np.random.default_rng(100 + hash((moving_handedness, fixed_handedness)) % 1000)
    max_landmark_err_mm = 0.0
    for _ in range(25):
        ijk = np.array(
            [
                rng.uniform(2.0, dims_moving[0] - 3.0),
                rng.uniform(2.0, dims_moving[1] - 3.0),
                rng.uniform(2.0, dims_moving[2] - 3.0),
            ],
            dtype=np.float64,
        )
        p_moving_lps = m_moving_lps @ np.array([ijk[0], ijk[1], ijk[2], 1.0])
        # Ground truth via independent FSL equation chain
        p_src_fsl = _independent_fsl_scaled_voxel_from_ijk(ijk, dims_moving, m_moving_lps)
        p_dst_fsl = F_gt @ p_src_fsl
        ijk_dst_gt = _independent_ijk_from_fsl_scaled_voxel(p_dst_fsl, dims_fixed, m_fixed_lps)
        p_fixed_gt_lps = (m_fixed_lps @ ijk_dst_gt)[:3]

        # Our converted LPS matrix
        p_fixed_est_lps = (M_out @ p_moving_lps)[:3]
        err_mm = float(np.linalg.norm(p_fixed_est_lps - p_fixed_gt_lps))
        max_landmark_err_mm = max(max_landmark_err_mm, err_mm)

        # Also check inverse roundtrip
        p_roundtrip_lps = (M_inv @ np.array([*p_fixed_est_lps, 1.0]))[:3]
        assert float(np.linalg.norm(p_roundtrip_lps - p_moving_lps[:3])) <= 1e-6

    assert max_landmark_err_mm <= 1e-3

    # Verify protocol dispatch works cleanly
    resp, should_exit = handle_message(
        {
            "id": "req-flirt-1",
            "schemaVersion": 1,
            "type": "operation",
            "operation": "spatial.importFlirtRegistration",
            "payload": {
                "schemaVersion": 1,
                "fixedGrid": fixed_grid,
                "movingGrid": moving_grid,
                "flirtMatrixText": flirt_text,
                "transformType": "affine",
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["result"]["movingHandedness"] == moving_handedness
    assert resp["result"]["fixedHandedness"] == fixed_handedness
    assert resp["result"]["matrixInverseMaxError"] <= 1e-6


def test_flirt_rejects_singular_and_non_affine_matrices() -> None:
    grid = _make_regular_grid((8, 8, 8), np.eye(4), frame_id="frame-bad")

    # Singular matrix (zero row)
    singular = [0.0] * 15 + [1.0]
    with pytest.raises(FlirtRegistrationError) as exc_sing:
        run_spatial_import_flirt_operation(
            {"schemaVersion": 1, "fixedGrid": grid, "movingGrid": grid, "flirtMatrix": singular}
        )
    assert exc_sing.value.code == "SPATIAL_MISMATCH"

    # Non-affine bottom row [0, 0, 1, 1]
    non_affine = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 1.0, 1.0,
    ]
    with pytest.raises(FlirtRegistrationError) as exc_na:
        run_spatial_import_flirt_operation(
            {"schemaVersion": 1, "fixedGrid": grid, "movingGrid": grid, "flirtMatrix": non_affine}
        )
    assert exc_na.value.code == "INVALID_ARGUMENT"

    # Non-rigid (scaled) matrix rejected when transformType == "rigid"
    scaled_mat = [
        1.2, 0.0, 0.0, 0.0,
        0.0, 0.85, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    with pytest.raises(FlirtRegistrationError) as exc_non_rigid:
        run_spatial_import_flirt_operation(
            {
                "schemaVersion": 1,
                "fixedGrid": grid,
                "movingGrid": grid,
                "flirtMatrix": scaled_mat,
                "transformType": "rigid",
            }
        )
    assert exc_non_rigid.value.code == "INVALID_ARGUMENT"
    assert exc_non_rigid.value.details["reason"] == "NON_RIGID_FLIRT_MATRIX"

    # Malformed text
    with pytest.raises(FlirtRegistrationError) as exc_txt:
        run_spatial_import_flirt_operation(
            {"schemaVersion": 1, "fixedGrid": grid, "movingGrid": grid, "flirtMatrixText": "1 2 3\n4 5 6"}
        )
    assert exc_txt.value.code == "INVALID_ARGUMENT"


# ---------------------------------------------------------------------------
# Stage 4: DWI bvec Polar-Decomposition Rotation Helper
# ---------------------------------------------------------------------------


def test_stage4_rotate_bvecs_extracts_pure_rotation_and_preserves_b0() -> None:
    R_true = _make_oblique_rotation(15.0, -22.0, 35.0)
    # Compose pure rotation with anisotropic scale + shear + translation
    A_stretch = np.array(
        [
            [1.25, 0.08, 0.0],
            [0.08, 0.92, 0.04],
            [0.0, 0.04, 1.10],
        ],
        dtype=np.float64,
    )
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R_true @ A_stretch
    M[:3, 3] = np.array([12.0, -8.5, 4.0], dtype=np.float64)

    bvecs = [
        [0.0, 0.0, 0.0],          # b0 must remain exact zero vector
        [1.0, 0.0, 0.0],          # +X
        [0.0, 2.0, 0.0],          # non-unit +Y -> unit-normalized after rotation
        [1.0, 1.0, 1.0],          # diagonal
    ]
    rotated = rotate_bvecs_by_registration(bvecs, M.reshape(16))

    assert np.allclose(rotated[0], [0.0, 0.0, 0.0], atol=1e-12)

    for idx in (1, 2, 3):
        v = np.array(bvecs[idx], dtype=np.float64)
        v_unit = v / np.linalg.norm(v)
        expected = R_true @ v_unit
        actual = np.array(rotated[idx], dtype=np.float64)
        assert np.linalg.norm(actual) == pytest.approx(1.0, abs=1e-6)
        assert np.linalg.norm(actual - expected) <= 1e-6


def test_stage4_rotate_bvecs_rejects_reflected_matrix_fail_closed() -> None:
    reflected = np.diag([-1.0, 1.0, 1.0, 1.0])
    with pytest.raises(FlirtRegistrationError) as exc_info:
        rotate_bvecs_by_registration([[1.0, 0.0, 0.0]], reflected.reshape(16))
    assert exc_info.value.code == "SPATIAL_MISMATCH"
    assert exc_info.value.details["reason"] == "REFLECTED_REGISTRATION_MATRIX"
