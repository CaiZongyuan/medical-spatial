"""Comprehensive unit, protocol, and real CRLM-CT-1005 parity tests for MS-14 NIfTI I/O."""

from __future__ import annotations

import gzip
import json
import math
import pathlib
import struct
import warnings

import numpy as np
import pytest
import SimpleITK as sitk

from medical_spatial_engine.dicom_decode import contains_local_filesystem_path
from medical_spatial_engine.geometry import apply_affine_4x4, euclidean_distance_3d
from medical_spatial_engine.mask_codec import decode_full_mask
from medical_spatial_engine.nifti_io import (
    GRID_CORNER_MATCH_TOLERANCE_MM,
    INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM,
    QFORM_SFORM_CORNER_TOLERANCE_MM,
    RAS_TO_LPS_4X4,
    NiftiIoError,
    decode_nifti_mask_set,
    decode_nifti_volume,
    export_paired_nifti_from_decoded,
    inspect_nifti_header,
    write_nifti_file,
)
from medical_spatial_engine.protocol import handle_message


def _make_oblique_ras_affine(
    spacing: tuple[float, float, float] = (0.75, 0.85, 2.0),
    origin_ras: tuple[float, float, float] = (110.25, 145.5, -280.0),
    angle_deg: float = 15.0,
    flip_x: bool = False,
) -> np.ndarray:
    rad = math.radians(angle_deg)
    c, s = math.cos(rad), math.sin(rad)
    rot_z = np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    scale = np.diag([(-spacing[0] if flip_x else spacing[0]), spacing[1], spacing[2]])
    mat = np.eye(4, dtype=np.float64)
    mat[:3, :3] = rot_z @ scale
    mat[:3, 3] = np.array(origin_ras, dtype=np.float64)
    return mat


def _find_crlm_decoded_dir() -> pathlib.Path | None:
    here = pathlib.Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / ".scratch" / "data" / "m0-decoded"
        if (candidate / "ct-manifest.json").exists() and (candidate / "seg-manifest.json").exists():
            return candidate
    return None


@pytest.mark.parametrize(
    ("nifti_version", "compress", "endian", "dtype_np", "expected_stored"),
    [
        (1, False, "<", np.int16, "int16"),
        (1, True, "<", np.int16, "int16"),
        (1, False, ">", np.int16, "int16"),
        (1, True, "<", np.uint16, "uint16"),
        (1, True, "<", np.uint8, "uint8"),
        (1, True, "<", np.int8, "int16"),
        (1, True, "<", np.int32, "float32"),
        (1, True, "<", np.uint32, "float32"),
        (1, True, "<", np.float32, "float32"),
        (1, True, "<", np.float64, "float32"),
        (2, False, "<", np.int16, "int16"),
        (2, True, "<", np.float32, "float32"),
    ],
)
def test_nifti_formats_dtypes_compression_and_simpleitk_parity(
    tmp_path: pathlib.Path,
    nifti_version: int,
    compress: bool,
    endian: str,
    dtype_np: type,
    expected_stored: str,
) -> None:
    nx, ny, nz = 12, 10, 6
    z, y, x = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
    vals = (x + 2 * y + 5 * z).astype(dtype_np)

    affine_ras = _make_oblique_ras_affine(
        spacing=(0.6, 0.9, 2.25),
        origin_ras=(80.5, 92.25, -140.0),
        angle_deg=12.0,
    )
    ext = ".nii.gz" if compress else ".nii"
    in_path = tmp_path / f"vol_v{nifti_version}_{expected_stored}{ext}"
    write_nifti_file(
        in_path,
        vals,
        affine_ras,
        nifti_version=nifti_version,
        qform_code=1,
        sform_code=1,
        spatial_unit_code=2,
        endian=endian,
        compress=compress,
    )

    out_dir = tmp_path / "staged"
    res = decode_nifti_volume(
        in_path,
        out_dir,
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
    )
    cal = res["calibration"]
    assert cal["formatVersion"] == f"nifti-{nifti_version}"
    assert cal["compressed"] is compress
    assert cal["endianness"] == ("little" if endian == "<" else "big")
    assert cal["storedDtype"] == expected_stored
    assert cal["spatialUnit"] == "mm"
    assert cal["selectedTransform"] == "sform"
    assert cal["selectionRule"] == "sform_preferred_consistent_with_qform"
    assert cal["transformMaxDeltaMm"] is not None
    assert cal["transformMaxDeltaMm"] <= QFORM_SFORM_CORNER_TOLERANCE_MM
    assert res["localFrameId"].startswith("local-nifti:")
    assert "dicomFrameOfReferenceUID" not in res["regularGrid"]["spatial"]

    # Verify mathematical RAS -> LPS truth for both NIfTI-1 and NIfTI-2, plus SimpleITK parity for NIfTI-1
    expected_lps = RAS_TO_LPS_4X4 @ affine_ras
    mat_lps = np.asarray(res["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    for pt in ([0, 0, 0], [nx - 1, ny - 1, nz - 1], [5, 4, 3]):
        ours_lps = apply_affine_4x4(mat_lps, [float(v) for v in pt])
        truth_lps = apply_affine_4x4(expected_lps, [float(v) for v in pt])
        assert euclidean_distance_3d(ours_lps, truth_lps) <= INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM

    if nifti_version == 1:
        sitk_img = sitk.ReadImage(str(in_path))
        assert list(sitk_img.GetSize()) == [nx, ny, nz]
        for pt in ([0, 0, 0], [nx - 1, ny - 1, nz - 1], [5, 4, 3]):
            ours_lps = apply_affine_4x4(mat_lps, [float(v) for v in pt])
            sitk_lps = list(sitk_img.TransformIndexToPhysicalPoint(tuple(pt)))
            assert euclidean_distance_3d(ours_lps, sitk_lps) <= INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM

    # Verify staged compute binary matches exact voxel values in [z, y, x] little-endian
    staged_bytes = (out_dir / res["stagedBinaryFileName"]).read_bytes()
    np_map = {"uint8": "<u1", "int16": "<i2", "uint16": "<u2", "float32": "<f4"}
    decoded_arr = np.frombuffer(staged_bytes, dtype=np_map[expected_stored]).reshape((nz, ny, nx))
    np.testing.assert_allclose(decoded_arr, vals.astype(decoded_arr.dtype), atol=0.0)


def test_nifti_unit_scaling_and_intensity_scaling(tmp_path: pathlib.Path) -> None:
    nx, ny, nz = 8, 6, 4
    raw = np.arange(nx * ny * nz, dtype=np.int16).reshape((nz, ny, nx))

    # Meter units (code=1): 0.001 m == 1.0 mm, origin 0.1 m == 100 mm
    affine_m = np.eye(4, dtype=np.float64)
    affine_m[0, 0] = 0.0005  # 0.5 mm
    affine_m[1, 1] = 0.00075  # 0.75 mm
    affine_m[2, 2] = 0.002  # 2.0 mm
    affine_m[:3, 3] = [0.1, 0.2, -0.3]

    path_m = tmp_path / "meters.nii.gz"
    write_nifti_file(
        path_m,
        raw,
        affine_m,
        spatial_unit_code=1,
        scl_slope=0.25,
        scl_inter=-50.5,
    )
    res_m = decode_nifti_volume(path_m, tmp_path / "out_m", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert res_m["calibration"]["spatialUnit"] == "m"
    assert res_m["calibration"]["unitScaleToMm"] == 1000.0
    assert res_m["calibration"]["pixdimMm"] == pytest.approx([0.5, 0.75, 2.0], abs=1e-4)
    assert res_m["calibration"]["sclSlope"] == pytest.approx(0.25, abs=1e-6)
    assert res_m["calibration"]["sclIntercept"] == pytest.approx(-50.5, abs=1e-6)
    assert res_m["calibration"]["scalingApplied"] is True
    # Raw samples preserved unmodified as int16; scaledValueRange reflects fractional scaling
    assert res_m["rawValueRange"] == {"min": 0.0, "max": float(nx * ny * nz - 1)}
    assert res_m["scaledValueRange"]["min"] == pytest.approx(-50.5, abs=1e-5)
    assert res_m["scaledValueRange"]["max"] == pytest.approx((nx * ny * nz - 1) * 0.25 - 50.5, abs=1e-4)

    # Micrometer units (code=3): 1000 um == 1.0 mm
    affine_um = np.eye(4, dtype=np.float64)
    affine_um[0, 0] = 500.0
    affine_um[1, 1] = 750.0
    affine_um[2, 2] = 2000.0
    affine_um[:3, 3] = [10000.0, 20000.0, -30000.0]
    path_um = tmp_path / "microns.nii"
    write_nifti_file(path_um, raw, affine_um, spatial_unit_code=3, scl_slope=0.0, scl_inter=999.0)
    res_um = decode_nifti_volume(path_um, tmp_path / "out_um", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert res_um["calibration"]["spatialUnit"] == "um"
    assert res_um["calibration"]["unitScaleToMm"] == 0.001
    assert res_um["calibration"]["pixdimMm"] == pytest.approx([0.5, 0.75, 2.0], abs=1e-4)
    # scl_slope == 0 disables scaling per NIfTI spec even if scl_inter != 0
    assert res_um["calibration"]["scalingApplied"] is False
    assert res_um["calibration"]["sclSlope"] == 1.0
    assert res_um["calibration"]["sclIntercept"] == 0.0


def test_nifti_qform_sform_selection_and_rejection_rules(tmp_path: pathlib.Path) -> None:
    arr = np.zeros((4, 6, 8), dtype=np.int16)
    affine_ras = _make_oblique_ras_affine(spacing=(0.5, 0.75, 2.0), origin_ras=(50.0, 60.0, -100.0))

    # 1. qform only (sform_code=0)
    p_qonly = tmp_path / "qonly.nii"
    write_nifti_file(p_qonly, arr, affine_ras, qform_code=1, sform_code=0)
    res_q = decode_nifti_volume(p_qonly, tmp_path / "oq", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert res_q["calibration"]["selectedTransform"] == "qform"
    assert res_q["calibration"]["selectionRule"] == "qform_only_sform_absent"
    assert res_q["calibration"]["sformLps"] is None

    # 2. sform only (qform_code=0)
    p_sonly = tmp_path / "sonly.nii"
    write_nifti_file(p_sonly, arr, affine_ras, qform_code=0, sform_code=2)
    res_s = decode_nifti_volume(p_sonly, tmp_path / "os", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert res_s["calibration"]["selectedTransform"] == "sform"
    assert res_s["calibration"]["selectionRule"] == "sform_only_qform_absent"
    assert res_s["calibration"]["qformLps"] is None

    # 3. Neither qform nor sform -> REJECT SPATIAL_MISMATCH
    p_none = tmp_path / "none.nii"
    write_nifti_file(p_none, arr, affine_ras, qform_code=0, sform_code=0)
    with pytest.raises(NiftiIoError) as exc_none:
        decode_nifti_volume(p_none, tmp_path / "onone", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_none.value.code == "SPATIAL_MISMATCH"
    assert exc_none.value.details["reason"] == "MISSING_SPATIAL_CALIBRATION"
    assert not contains_local_filesystem_path(exc_none.value.message)

    # 4. Unknown spatial unit (code=0) -> REJECT SPATIAL_MISMATCH
    p_unk = tmp_path / "unknown_unit.nii"
    write_nifti_file(p_unk, arr, affine_ras, spatial_unit_code=0)
    with pytest.raises(NiftiIoError) as exc_unk:
        decode_nifti_volume(p_unk, tmp_path / "ounk", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_unk.value.code == "SPATIAL_MISMATCH"
    assert exc_unk.value.details["reason"] == "UNKNOWN_SPATIAL_UNIT"

    # 5. Conflicting qform vs sform (+3.5 mm shift) -> REJECT SPATIAL_MISMATCH
    shifted_sform = affine_ras.copy()
    shifted_sform[0, 3] += 3.5
    p_conflict = tmp_path / "conflict.nii.gz"
    write_nifti_file(
        p_conflict,
        arr,
        affine_ras,
        qform_code=1,
        sform_code=1,
        qform_ras=affine_ras,
        sform_ras=shifted_sform,
    )
    with pytest.raises(NiftiIoError) as exc_conf:
        decode_nifti_volume(p_conflict, tmp_path / "oconf", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_conf.value.code == "SPATIAL_MISMATCH"
    assert exc_conf.value.details["reason"] == "QFORM_SFORM_CONFLICT"
    assert exc_conf.value.details["maxCornerDeltaMm"] == pytest.approx(3.5, abs=1e-3)
    assert exc_conf.value.details["qformCode"] == 1
    assert exc_conf.value.details["sformCode"] == 1
    assert len(exc_conf.value.details["qformLps"]) == 16
    assert len(exc_conf.value.details["sformLps"]) == 16

    # Inspect header returns non-throwing diagnostic for conflicting header
    insp = inspect_nifti_header(p_conflict, allowed_input_root=tmp_path)
    assert insp["valid"] is False
    assert insp["diagnostic"]["code"] == "SPATIAL_MISMATCH"
    assert insp["diagnostic"]["details"]["reason"] == "QFORM_SFORM_CONFLICT"


def test_nifti_unsupported_split_corrupt_and_nonfinite(tmp_path: pathlib.Path) -> None:
    arr = np.zeros((4, 6, 8), dtype=np.int16)
    affine_ras = _make_oblique_ras_affine()

    # Split ni1 header rejected
    split_path = tmp_path / "split.hdr"
    write_nifti_file(split_path, arr, affine_ras, compress=False)
    raw = bytearray(split_path.read_bytes())
    raw[344:348] = b"ni1\x00"
    split_path.write_bytes(bytes(raw))
    with pytest.raises(NiftiIoError) as exc_split:
        decode_nifti_volume(split_path, tmp_path / "osplit", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_split.value.code == "UNSUPPORTED_FORMAT"
    assert exc_split.value.details["reason"] == "SPLIT_NIFTI_UNSUPPORTED"

    # Unsupported datatype (complex64 = 32)
    complex_path = tmp_path / "complex.nii"
    write_nifti_file(complex_path, arr, affine_ras, compress=False)
    raw_c = bytearray(complex_path.read_bytes())
    struct.pack_into("<2h", raw_c, 70, 32, 64)
    complex_path.write_bytes(bytes(raw_c))
    with pytest.raises(NiftiIoError) as exc_dt:
        decode_nifti_volume(complex_path, tmp_path / "oc", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_dt.value.code == "UNSUPPORTED_FORMAT"
    assert exc_dt.value.details["reason"] == "UNSUPPORTED_NIFTI_DATATYPE"

    # Non-finite float32 (NaN) rejected
    f_arr = np.zeros((4, 6, 8), dtype=np.float32)
    f_arr[1, 2, 3] = np.nan
    nan_path = tmp_path / "nan.nii.gz"
    write_nifti_file(nan_path, f_arr, affine_ras)
    with pytest.raises(NiftiIoError) as exc_nan:
        decode_nifti_volume(nan_path, tmp_path / "onan", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_nan.value.code == "INVALID_ARGUMENT"
    assert exc_nan.value.details["reason"] == "NON_FINITE_VOXELS"

    # Truncated gzip rejected
    bad_gz = tmp_path / "bad.nii.gz"
    bad_gz.write_bytes(b"\x1f\x8b\x08\x00truncated_garbage")
    with pytest.raises(NiftiIoError) as exc_gz:
        decode_nifti_volume(bad_gz, tmp_path / "ogz", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_gz.value.code == "CORRUPT_ASSET"
    assert exc_gz.value.details["reason"] == "CORRUPT_GZIP_STREAM"


def test_nifti_flipped_axis_landmark_parity_and_mask_validation(tmp_path: pathlib.Path) -> None:
    nx, ny, nz = 16, 12, 8
    z, y, x = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
    vol = (100 + x + 10 * y + 100 * z).astype(np.int16)

    affine_ras = _make_oblique_ras_affine(
        spacing=(0.75, 0.8, 1.5),
        origin_ras=(120.0, 140.0, -250.0),
        angle_deg=0.0,
    )
    vol_path = tmp_path / "vol.nii.gz"
    write_nifti_file(vol_path, vol, affine_ras)

    # Flipped along X with compensated RAS origin & -X column -> identical LPS world coordinates!
    vol_flip = np.ascontiguousarray(vol[:, :, ::-1])
    affine_flip_ras = affine_ras.copy()
    affine_flip_ras[:3, 3] = apply_affine_4x4(affine_ras, [float(nx - 1), 0.0, 0.0])
    affine_flip_ras[:3, 0] = -affine_flip_ras[:3, 0]
    vol_flip_path = tmp_path / "vol_flipped.nii.gz"
    write_nifti_file(vol_flip_path, vol_flip, affine_flip_ras)

    dec_orig = decode_nifti_volume(vol_path, tmp_path / "o1", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    dec_flip = decode_nifti_volume(vol_flip_path, tmp_path / "o2", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert dec_orig["calibration"]["qfac"] == 1
    assert dec_flip["calibration"]["qfac"] == -1
    assert dec_orig["calibration"]["handednessLps"] == "right-handed"
    assert dec_flip["calibration"]["handednessLps"] == "left-handed"

    mat_orig = np.asarray(dec_orig["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    mat_flip = np.asarray(dec_flip["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    arr_orig = np.frombuffer((tmp_path / "o1" / dec_orig["stagedBinaryFileName"]).read_bytes(), dtype="<i2").reshape((nz, ny, nx))
    arr_flip = np.frombuffer((tmp_path / "o2" / dec_flip["stagedBinaryFileName"]).read_bytes(), dtype="<i2").reshape((nz, ny, nx))

    for lx, ly, lz in [(3, 5, 2), (11, 8, 6), (0, 0, 0), (nx - 1, ny - 1, nz - 1)]:
        w_orig = apply_affine_4x4(mat_orig, [float(lx), float(ly), float(lz)])
        w_flip = apply_affine_4x4(mat_flip, [float(nx - 1 - lx), float(ly), float(lz)])
        assert euclidean_distance_3d(w_orig, w_flip) <= INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM
        assert int(arr_orig[lz, ly, lx]) == int(arr_flip[lz, ly, nx - 1 - lx])

    # Overlapping per-object binary masks + empty object + multi-label mask
    mask_a = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_a[2:6, 3:9, 4:12] = 1
    mask_b = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask_b[3:5, 5:8, 6:10] = 1  # fully inside mask_a
    mask_empty = np.zeros((nz, ny, nx), dtype=np.uint8)
    multi = np.zeros((nz, ny, nx), dtype=np.uint8)
    multi[1:3, 1:4, 1:5] = 7

    pa = tmp_path / "mask_a.nii.gz"
    pb = tmp_path / "mask_b.nii.gz"
    pe = tmp_path / "mask_empty.nii.gz"
    pm = tmp_path / "mask_multi.nii.gz"
    write_nifti_file(pa, mask_a, affine_ras)
    write_nifti_file(pb, mask_b, affine_ras)
    write_nifti_file(pe, mask_empty, affine_ras)
    write_nifti_file(pm, multi, affine_ras)

    mask_out_dir = tmp_path / "mask_out"
    res_masks = decode_nifti_mask_set(
        reference_grid=dec_orig["regularGrid"],
        segments=[
            {"segmentId": "liver", "segmentNumber": 1, "label": "Liver", "filePath": str(pa)},
            {"segmentId": "tumor", "segmentNumber": 2, "label": "Tumor", "filePath": str(pb)},
            {"segmentId": "empty_obj", "segmentNumber": 3, "label": "Empty", "filePath": str(pe)},
            {"segmentId": "label7", "segmentNumber": 4, "label": "Label7", "filePath": str(pm), "labelValue": 7},
        ],
        output_dir=mask_out_dir,
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
        sample_voxels=[{"id": "tumor_center", "voxelXYZ": [7, 6, 4]}],
    )
    assert len(res_masks["segments"]) == 4
    seg_a, seg_b, seg_e, seg_m = res_masks["segments"]
    assert seg_a["voxelCount"] == int(mask_a.sum())
    assert seg_b["voxelCount"] == int(mask_b.sum())
    assert seg_e["empty"] is True and seg_e["stagedCheckpointFileName"] is None
    assert seg_m["voxelCount"] == int((multi == 7).sum())

    # Roundtrip D05 checkpoints bit-for-bit
    man_a = json.loads((mask_out_dir / seg_a["stagedManifestFileName"]).read_text(encoding="utf-8"))
    pay_a = (mask_out_dir / seg_a["stagedCheckpointFileName"]).read_bytes()
    np.testing.assert_array_equal(decode_full_mask(man_a, pay_a), mask_a)

    # Verify overlap relation a_contains_b
    ov_ab = next(o for o in res_masks["overlaps"] if o["segmentNumbers"] == [1, 2])
    assert ov_ab["overlapVoxelCount"] == int(mask_b.sum())
    assert ov_ab["relation"] == "a_contains_b"

    # Negative 1: Same shape mask with missing calibration (qform=0, sform=0) -> SPATIAL_MISMATCH
    p_uncal = tmp_path / "mask_uncal.nii.gz"
    write_nifti_file(p_uncal, mask_a, affine_ras, qform_code=0, sform_code=0)
    with pytest.raises(NiftiIoError) as exc_uncal:
        decode_nifti_mask_set(
            reference_grid=dec_orig["regularGrid"],
            segments=[{"segmentId": "u", "label": "Uncal", "filePath": str(p_uncal)}],
            output_dir=tmp_path / "fail_u",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_uncal.value.code == "SPATIAL_MISMATCH"
    assert exc_uncal.value.details["reason"] == "MASK_MISSING_SPATIAL_CALIBRATION"
    assert exc_uncal.value.details["sameDimensionsAsReference"] is True

    # Negative 2: Same shape mask with flipped X affine -> SPATIAL_MISMATCH (SAME_SHAPE_SPATIAL_MISMATCH)
    p_flip_mask = tmp_path / "mask_flip_x.nii.gz"
    write_nifti_file(p_flip_mask, mask_a[:, :, ::-1], affine_flip_ras)
    with pytest.raises(NiftiIoError) as exc_fm:
        decode_nifti_mask_set(
            reference_grid=dec_orig["regularGrid"],
            segments=[{"segmentId": "f", "label": "Flip", "filePath": str(p_flip_mask)}],
            output_dir=tmp_path / "fail_f",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_fm.value.code == "SPATIAL_MISMATCH"
    assert exc_fm.value.details["reason"] == "SAME_SHAPE_SPATIAL_MISMATCH"
    assert exc_fm.value.details["flippedAxes"] == ["X"]
    assert exc_fm.value.details["requiresExplicitResamplingRevision"] is True

    # Negative 3: Non-binary mask without labelValue -> INVALID_ARGUMENT
    with pytest.raises(NiftiIoError) as exc_nb:
        decode_nifti_mask_set(
            reference_grid=dec_orig["regularGrid"],
            segments=[{"segmentId": "m", "label": "Multi", "filePath": str(pm)}],
            output_dir=tmp_path / "fail_m",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_nb.value.code == "INVALID_ARGUMENT"
    assert exc_nb.value.details["reason"] == "NON_BINARY_MASK_WITHOUT_LABEL_VALUE"


def test_worker_protocol_nifti_operations(tmp_path: pathlib.Path) -> None:
    arr = np.arange(8 * 6 * 4, dtype=np.int16).reshape((4, 6, 8))
    affine_ras = _make_oblique_ras_affine()
    p_vol = tmp_path / "proto.nii.gz"
    write_nifti_file(p_vol, arr, affine_ras)

    resp_insp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "n-insp-1",
            "type": "operation",
            "operation": "nifti.inspectHeader",
            "payload": {
                "schemaVersion": 1,
                "niftiPath": str(p_vol),
                "allowedInputRoot": str(tmp_path),
            },
        }
    )
    assert not should_exit
    assert resp_insp["ok"] is True
    assert resp_insp["result"]["valid"] is True

    progress_events: list[dict[str, object]] = []
    resp_dec, _ = handle_message(
        {
            "schemaVersion": 1,
            "id": "n-vol-1",
            "type": "operation",
            "operation": "nifti.decodeVolume",
            "payload": {
                "schemaVersion": 1,
                "niftiPath": str(p_vol),
                "outputDir": str(tmp_path / "stage_proto"),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(tmp_path),
            },
        },
        emit_progress=progress_events.append,
    )
    assert resp_dec["ok"] is True
    assert len(progress_events) >= 3
    assert resp_dec["result"]["regularGrid"]["dimensionsXYZ"] == [8, 6, 4]


@pytest.mark.parametrize("bad_offset", [0.0, -16.0, 344.0, 352.5, float("nan")])
def test_nifti1_invalid_vox_offset_rejected(
    tmp_path: pathlib.Path,
    bad_offset: float,
) -> None:
    arr = np.zeros((2, 4, 4), dtype=np.int16)
    affine_ras = _make_oblique_ras_affine()
    p = tmp_path / "bad_offset.nii"
    write_nifti_file(p, arr, affine_ras, compress=False)
    raw = bytearray(p.read_bytes())
    struct.pack_into("<f", raw, 108, bad_offset)
    p.write_bytes(bytes(raw))

    with pytest.raises(NiftiIoError) as exc_info:
        decode_nifti_volume(p, tmp_path / "out", allowed_input_root=tmp_path, allowed_output_root=tmp_path)
    assert exc_info.value.code == "CORRUPT_ASSET"
    assert exc_info.value.details["reason"] == "INVALID_VOX_OFFSET"


def test_single_slice_3d_nifti_qform_sform_conflict_detected(tmp_path: pathlib.Path) -> None:
    arr = np.zeros((1, 6, 8), dtype=np.int16)  # nz == 1 single-slice 3D volume
    qform_ras = np.diag([1.0, 1.0, 2.0, 1.0])
    sform_conflict = np.diag([1.0, 1.0, -50.0, 1.0])  # opposite sign & mismatched Z spacing

    p_conflict = tmp_path / "single_slice_conflict.nii.gz"
    write_nifti_file(
        p_conflict,
        arr,
        qform_ras,
        qform_code=1,
        sform_code=1,
        qform_ras=qform_ras,
        sform_ras=sform_conflict,
    )
    with pytest.raises(NiftiIoError) as exc_info:
        decode_nifti_volume(
            p_conflict,
            tmp_path / "out_conflict",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_info.value.code == "SPATIAL_MISMATCH"
    assert exc_info.value.details["reason"] == "QFORM_SFORM_CONFLICT"
    assert exc_info.value.details["maxCornerDeltaMm"] >= 52.0 - 1e-3

    # Matching single-slice qform & sform still succeeds cleanly
    p_ok = tmp_path / "single_slice_ok.nii.gz"
    write_nifti_file(p_ok, arr, qform_ras, qform_code=1, sform_code=1)
    res_ok = decode_nifti_volume(
        p_ok,
        tmp_path / "out_ok",
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
    )
    assert res_ok["regularGrid"]["dimensionsXYZ"] == [8, 6, 1]


def test_infinite_scl_slope_and_scaling_overflow_rejected(tmp_path: pathlib.Path) -> None:
    arr = np.ones((2, 4, 4), dtype=np.int16)
    affine_ras = _make_oblique_ras_affine()

    # +inf and -inf scl_slope must be rejected with INVALID_ARGUMENT (NON_FINITE_SCL_SLOPE)
    for idx, inf_slope in enumerate([float("inf"), float("-inf")]):
        p_inf = tmp_path / f"inf_slope_{idx}.nii"
        write_nifti_file(p_inf, arr, affine_ras, scl_slope=inf_slope, scl_inter=0.0, compress=False)
        with pytest.raises(NiftiIoError) as exc_inf:
            decode_nifti_volume(
                p_inf,
                tmp_path / f"out_inf_{idx}",
                allowed_input_root=tmp_path,
                allowed_output_root=tmp_path,
            )
        assert exc_inf.value.code == "INVALID_ARGUMENT"
        assert exc_inf.value.details["reason"] == "NON_FINITE_SCL_SLOPE"

    # NaN scl_slope disables scaling per NIfTI spec (slope=1, inter=0)
    p_nan_slope = tmp_path / "nan_slope.nii"
    write_nifti_file(p_nan_slope, arr, affine_ras, scl_slope=float("nan"), scl_inter=123.0, compress=False)
    res_nan = decode_nifti_volume(
        p_nan_slope,
        tmp_path / "out_nan_slope",
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
    )
    assert res_nan["calibration"]["scalingApplied"] is False
    assert res_nan["calibration"]["sclSlope"] == 1.0
    assert res_nan["calibration"]["sclIntercept"] == 0.0

    # Volume intensity scaling overflow (NIfTI-2 float64 slope=1e308 * raw=10.0 -> inf)
    vol_big = np.full((2, 4, 4), 10.0, dtype=np.float32)
    p_vol_ovf = tmp_path / "vol_ovf.nii"
    write_nifti_file(
        p_vol_ovf,
        vol_big,
        affine_ras,
        nifti_version=2,
        scl_slope=1e308,
        scl_inter=0.0,
        compress=False,
    )
    with pytest.raises(NiftiIoError) as exc_vovf:
        decode_nifti_volume(
            p_vol_ovf,
            tmp_path / "out_vovf",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_vovf.value.code == "INVALID_ARGUMENT"
    assert exc_vovf.value.details["reason"] == "INTENSITY_SCALING_OVERFLOW"

    # Reference grid for mask overflow tests
    p_ref = tmp_path / "ref.nii.gz"
    write_nifti_file(p_ref, arr, affine_ras)
    ref_dec = decode_nifti_volume(p_ref, tmp_path / "out_ref", allowed_input_root=tmp_path, allowed_output_root=tmp_path)

    # Mask scaling overflow (1e308 * 2 -> inf) with zero RuntimeWarnings
    p_mask_ovf = tmp_path / "mask_ovf.nii"
    mask_two = np.full((2, 4, 4), 2, dtype=np.int16)
    write_nifti_file(
        p_mask_ovf,
        mask_two,
        affine_ras,
        nifti_version=2,
        scl_slope=1e308,
        scl_inter=0.0,
        compress=False,
    )
    with warnings.catch_warnings():
        warnings.simplefilter("error", RuntimeWarning)
        with pytest.raises(NiftiIoError) as exc_movf:
            decode_nifti_mask_set(
                reference_grid=ref_dec["regularGrid"],
                segments=[{"segmentId": "ovf", "label": "Overflow", "filePath": str(p_mask_ovf)}],
                output_dir=tmp_path / "out_movf",
                allowed_input_root=tmp_path,
                allowed_output_root=tmp_path,
            )
    assert exc_movf.value.code == "INVALID_ARGUMENT"
    assert exc_movf.value.details["reason"] == "MASK_SCALING_OVERFLOW"

    # Mask float64 out-of-int64-range (1e30) rejected cleanly with zero RuntimeWarnings
    p_mask_huge = tmp_path / "mask_huge.nii"
    mask_huge = np.full((2, 4, 4), 1e30, dtype=np.float64)
    write_nifti_file(p_mask_huge, mask_huge, affine_ras, nifti_version=2, compress=False)
    with warnings.catch_warnings():
        warnings.simplefilter("error", RuntimeWarning)
        with pytest.raises(NiftiIoError) as exc_huge:
            decode_nifti_mask_set(
                reference_grid=ref_dec["regularGrid"],
                segments=[{"segmentId": "huge", "label": "Huge", "filePath": str(p_mask_huge)}],
                output_dir=tmp_path / "out_huge",
                allowed_input_root=tmp_path,
                allowed_output_root=tmp_path,
            )
    assert exc_huge.value.code == "INVALID_ARGUMENT"
    assert exc_huge.value.details["reason"] == "MASK_VALUE_OUT_OF_INT64_RANGE"


def test_real_crlm_ct_1005_traceable_nifti_roundtrip_and_variants(
    tmp_path: pathlib.Path,
) -> None:
    """Real TCIA CRLM-CT-1005 paired CT + 5 overlapping segments -> traceable NIfTI round-trip."""
    decoded_dir = _find_crlm_decoded_dir()
    if decoded_dir is None:
        pytest.skip("Local CRLM-CT-1005 decoded fixture (.scratch/data/m0-decoded) not present.")

    nifti_dir = tmp_path / "crlm_nifti"
    conv = export_paired_nifti_from_decoded(decoded_dir, nifti_dir)

    # Zero host path leakage in conversion manifest
    assert not contains_local_filesystem_path(json.dumps(conv))
    assert conv["grid"]["dimensionsXYZ"] == [512, 512, 141]
    assert len(conv["segments"]) == 5

    # 1. Import ct.nii.gz and verify 0-voxel diff vs original HU & exact landmark LPS
    vol_stage = tmp_path / "stage_vol"
    vol_res = decode_nifti_volume(
        nifti_dir / "ct.nii.gz",
        vol_stage,
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
    )
    assert vol_res["regularGrid"]["dimensionsXYZ"] == [512, 512, 141]
    assert vol_res["regularGrid"]["dtype"] == "int16"
    assert vol_res["localFrameId"].startswith("local-nifti:")
    assert "dicomFrameOfReferenceUID" not in vol_res["regularGrid"]["spatial"]
    assert vol_res["scaledValueRange"] == {"min": -3024.0, "max": 3071.0}

    orig_ct_raw = np.frombuffer((decoded_dir / "ct.int16.bin").read_bytes(), dtype="<i2").reshape((141, 512, 512))
    orig_ct_hu = (orig_ct_raw.astype(np.int32) - 1024).astype(np.int16)
    imported_ct = np.frombuffer((vol_stage / vol_res["stagedBinaryFileName"]).read_bytes(), dtype="<i2").reshape((141, 512, 512))
    assert int(np.count_nonzero(orig_ct_hu != imported_ct)) == 0
    # Known CRLM-CT-1005 Tumor_1 interior landmark [124, 167, 87] -> HU=77, LPS=[-101.835984, -84.662172, -292.5]
    assert int(imported_ct[87, 167, 124]) == 77
    mat_lps = np.asarray(vol_res["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    tumor_lps = apply_affine_4x4(mat_lps, [124.0, 167.0, 87.0])
    assert euclidean_distance_3d(tumor_lps, [-101.835984, -84.662172, -292.5]) <= INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM

    # 2. Import all 5 independent overlapping masks bound to ct.nii.gz RegularGrid
    mask_stage = tmp_path / "stage_masks"
    seg_inputs = [
        {
            "segmentId": s["segmentId"],
            "segmentNumber": s["segmentNumber"],
            "label": s["label"],
            "categoryCodeMeaning": s.get("categoryCodeMeaning"),
            "propertyTypeCodeMeaning": s.get("propertyTypeCodeMeaning"),
            "filePath": str(nifti_dir / s["relativeNiftiPath"]),
        }
        for s in conv["segments"]
    ]
    mask_res = decode_nifti_mask_set(
        reference_grid=vol_res["regularGrid"],
        segments=seg_inputs,
        output_dir=mask_stage,
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
        sample_voxels=[{"id": "tumor_1_interior", "voxelXYZ": [124, 167, 87]}],
    )
    assert len(mask_res["segments"]) == 5

    # Verify 0 voxel diff, exact logicalMaskSha256, exact voxel counts & D05 round-trip
    for exp_seg, got_seg in zip(conv["segments"], mask_res["segments"]):
        assert got_seg["voxelCount"] == exp_seg["expectedVoxelCount"]
        assert got_seg["logicalMaskSha256"] == exp_seg["sourceLogicalMaskSha256"]
        assert got_seg["gridAlignmentMaxCornerDeltaMm"] <= GRID_CORNER_MATCH_TOLERANCE_MM
        man = json.loads((mask_stage / got_seg["stagedManifestFileName"]).read_text(encoding="utf-8"))
        pay = (mask_stage / got_seg["stagedCheckpointFileName"]).read_bytes()
        decoded_mask = decode_full_mask(man, pay)
        orig_mask = np.frombuffer(
            (decoded_dir / "masks" / f"segment_{exp_seg['segmentNumber']}.u8.bin").read_bytes(),
            dtype=np.uint8,
        ).reshape((141, 512, 512))
        assert int(np.count_nonzero(decoded_mask != orig_mask)) == 0

    # Verify all 10 pairwise overlaps match MS-04 reference exactly!
    assert len(mask_res["overlaps"]) == len(conv["expectedOverlaps"])
    for exp_ov, got_ov in zip(conv["expectedOverlaps"], mask_res["overlaps"]):
        assert got_ov["segmentNumbers"] == exp_ov["segmentNumbers"]
        assert got_ov["overlapVoxelCount"] == exp_ov["overlapVoxelCount"]
        assert got_ov["relation"] == exp_ov["relation"]

    # 3. Verify orientation-flipped CT (ct_flipped_x.nii.gz) preserves exact world landmark & HU
    flip_stage = tmp_path / "stage_flip"
    flip_res = decode_nifti_volume(
        nifti_dir / "variants" / "ct_flipped_x.nii.gz",
        flip_stage,
        allowed_input_root=tmp_path,
        allowed_output_root=tmp_path,
    )
    assert flip_res["calibration"]["qfac"] == -1
    assert flip_res["calibration"]["handednessLps"] == "left-handed"
    mat_flip = np.asarray(flip_res["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    flipped_tumor_lps = apply_affine_4x4(mat_flip, [511.0 - 124.0, 167.0, 87.0])
    assert euclidean_distance_3d(flipped_tumor_lps, tumor_lps) <= INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM
    flip_ct = np.frombuffer((flip_stage / flip_res["stagedBinaryFileName"]).read_bytes(), dtype="<i2").reshape((141, 512, 512))
    assert int(flip_ct[87, 167, 511 - 124]) == 77

    # 4. Verify X-flipped mask rejected against canonical ct.nii.gz
    with pytest.raises(NiftiIoError) as exc_flip_mask:
        decode_nifti_mask_set(
            reference_grid=vol_res["regularGrid"],
            segments=[
                {
                    "segmentId": "tumor-flipped",
                    "label": "Tumor_1_Flipped",
                    "filePath": str(nifti_dir / "variants" / "mask_flipped_x_mismatch.nii.gz"),
                }
            ],
            output_dir=tmp_path / "stage_flip_mask_fail",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_flip_mask.value.code == "SPATIAL_MISMATCH"
    assert exc_flip_mask.value.details["reason"] == "SAME_SHAPE_SPATIAL_MISMATCH"
    assert exc_flip_mask.value.details["flippedAxes"] == ["X"]

    # 5. Verify conflicting qform/sform CT rejected with exact 5.0 mm delta diagnostic
    with pytest.raises(NiftiIoError) as exc_conf:
        decode_nifti_volume(
            nifti_dir / "variants" / "ct_conflicting_qform_sform.nii.gz",
            tmp_path / "stage_conf_fail",
            allowed_input_root=tmp_path,
            allowed_output_root=tmp_path,
        )
    assert exc_conf.value.code == "SPATIAL_MISMATCH"
    assert exc_conf.value.details["reason"] == "QFORM_SFORM_CONFLICT"
    assert exc_conf.value.details["maxCornerDeltaMm"] == pytest.approx(5.0, abs=1e-3)
