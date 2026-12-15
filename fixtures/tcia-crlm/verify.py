# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "pydicom==3.0.2",
#   "numpy==2.5.5",
# ]
# ///
"""Verify a fetched TCIA Colorectal-Liver-Metastases CT + BINARY SEG directory against manifest.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import pathlib
from typing import Any

import numpy as np
import pydicom

SUPPORTED_TRANSFER_SYNTAXES: dict[str, str] = {
    "1.2.840.10008.1.2": "Implicit VR Little Endian",
    "1.2.840.10008.1.2.1": "Explicit VR Little Endian",
    "1.2.840.10008.1.2.2": "Explicit VR Big Endian",
    "1.2.840.10008.1.2.5": "RLE Lossless",
}

DEFAULT_MANIFEST = pathlib.Path(__file__).resolve().parent / "manifest.json"
DEFAULT_POLICY = pathlib.Path(__file__).resolve().parent / "blind-eval-policy.json"


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _make_error(code: str, target: str, message: str, **details: Any) -> dict[str, Any]:
    err: dict[str, Any] = {"code": code, "target": target, "message": message}
    if details:
        err["details"] = details
    return err


def validate_schema_version(doc: dict[str, Any], target: str, expected: int = 1) -> dict[str, Any] | None:
    actual = doc.get("schemaVersion")
    if type(actual) is not int or actual != expected:
        return _make_error(
            "UNSUPPORTED_SCHEMA_VERSION",
            target,
            f"Unsupported {target} schemaVersion: expected {expected}, got {actual!r}.",
            expected=expected,
            actual=actual,
        )
    return None


def check_blind_eval_policy(manifest: dict[str, Any], policy_path: pathlib.Path | None) -> list[dict[str, Any]]:
    errors: list[dict[str, Any]] = []
    if policy_path is None or not policy_path.exists() or not policy_path.is_file():
        return [
            _make_error(
                "POLICY_FILE_NOT_FOUND",
                "blind-eval-policy.json",
                "Required blind-evaluation policy file does not exist; failing closed.",
            )
        ]

    policy = json.loads(policy_path.read_text(encoding="utf-8"))
    policy_schema_err = validate_schema_version(policy, "blind-eval-policy.json")
    if policy_schema_err is not None:
        return [policy_schema_err]

    expected_role = str(policy.get("visibleDefaultCase", {}).get("role", "default-visible-public-case"))
    holdout = policy.get("blindEvalHoldout", {})
    prefix = holdout.get("reservedPatientIdPrefix", "")
    num_min = holdout.get("reservedPatientNumberMin")
    num_max = holdout.get("reservedPatientNumberMax")
    designated = set(holdout.get("designatedHoldoutCohortExamples", []))

    patient_id = str(manifest.get("case", {}).get("patientId", ""))
    role = str(manifest.get("role", ""))

    in_range = False
    if prefix and patient_id.startswith(prefix) and num_min is not None and num_max is not None:
        suffix = patient_id[len(prefix) :]
        if suffix.isdigit() and int(num_min) <= int(suffix) <= int(num_max):
            in_range = True

    if role != expected_role:
        errors.append(
            _make_error(
                "BLIND_EVAL_HOLDOUT_VIOLATION",
                patient_id or "<unknown>",
                (
                    f"Manifest role '{role}' does not match allowed visible default role '{expected_role}'; "
                    "non-default manifests must not be used in the visible default workflow."
                ),
                expectedRole=expected_role,
                actualRole=role,
            )
        )

    if patient_id in designated or in_range:
        errors.append(
            _make_error(
                "BLIND_EVAL_HOLDOUT_VIOLATION",
                patient_id or "<unknown>",
                (
                    f"Patient '{patient_id}' (role='{role}') falls inside the reserved blind-evaluation "
                    f"holdout policy ({prefix}{num_min}..{prefix}{num_max}) and must not be mixed into "
                    "visible default fixtures."
                ),
            )
        )
    return errors


def verify_directory(
    data_dir: pathlib.Path,
    manifest_path: pathlib.Path = DEFAULT_MANIFEST,
    policy_path: pathlib.Path | None = DEFAULT_POLICY,
) -> dict[str, Any]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    errors: list[dict[str, Any]] = []
    manifest_schema_err = validate_schema_version(manifest, "manifest.json")
    if manifest_schema_err is not None:
        errors.append(manifest_schema_err)
    policy_errors = check_blind_eval_policy(manifest, policy_path)
    errors.extend(policy_errors)

    report: dict[str, Any] = {
        "schemaVersion": 1,
        "status": "fail",
        "fixtureId": manifest.get("fixtureId"),
        "manifestVersion": manifest.get("manifestVersion"),
        "patientId": manifest.get("case", {}).get("patientId"),
        "checks": {
            "blindEvalSeparation": len(policy_errors) == 0,
            "fileInventory": False,
            "fileIntegrity": False,
            "ctEncodingAndGeometry": False,
            "segEncodingAndAlignment": False,
            "segmentsAndOverlaps": False,
            "landmarks": False,
        },
        "summary": {
            "expectedFileCount": 0,
            "verifiedFileCount": 0,
            "totalVerifiedBytes": 0,
            "ctTransferSyntaxes": [],
            "segTransferSyntaxes": [],
            "segSegmentationType": None,
            "ctDimensionsXYZ": None,
            "verifiedSegmentCount": 0,
            "verifiedLandmarkCount": 0,
        },
        "errors": errors,
    }

    if manifest_schema_err is not None:
        return report

    if not data_dir.exists() or not data_dir.is_dir():
        errors.append(_make_error("DIRECTORY_NOT_FOUND", ".", "Target data directory does not exist or is not a directory."))
        return report

    ct_meta = manifest["series"]["ct"]
    seg_meta = manifest["series"]["seg"]
    expected_instances: list[dict[str, Any]] = list(ct_meta["instances"]) + list(seg_meta["instances"])
    expected_by_rel: dict[str, dict[str, Any]] = {inst["relativePath"]: inst for inst in expected_instances}
    report["summary"]["expectedFileCount"] = len(expected_instances)

    # 1. File inventory check (missing / unexpected)
    actual_rel_files = sorted(
        p.relative_to(data_dir).as_posix() for p in data_dir.rglob("*") if p.is_file()
    )
    actual_set = set(actual_rel_files)
    expected_set = set(expected_by_rel.keys())

    missing = sorted(expected_set - actual_set)
    unexpected = sorted(actual_set - expected_set)
    for rel in missing:
        errors.append(_make_error("MISSING_FILE", rel, f"Expected file is missing: {rel}"))
    for rel in unexpected:
        errors.append(_make_error("UNEXPECTED_FILE", rel, f"Unexpected file present in target directory: {rel}"))
    report["checks"]["fileInventory"] = not missing and not unexpected

    # 2. Byte length and SHA-256 integrity check
    verified_files = 0
    total_bytes = 0
    integrity_ok = not missing
    for rel in sorted(expected_set & actual_set):
        inst = expected_by_rel[rel]
        fpath = data_dir / rel
        actual_len = fpath.stat().st_size
        expected_len = int(inst["byteLength"])
        actual_sha = sha256_file(fpath)
        expected_sha = str(inst["sha256"])

        file_ok = True
        if actual_len != expected_len:
            file_ok = False
            integrity_ok = False
            errors.append(
                _make_error(
                    "BYTE_LENGTH_MISMATCH",
                    rel,
                    f"Byte length mismatch for {rel}: expected {expected_len}, got {actual_len}",
                    expected=expected_len,
                    actual=actual_len,
                )
            )
        if actual_sha != expected_sha:
            file_ok = False
            integrity_ok = False
            errors.append(
                _make_error(
                    "SHA256_MISMATCH",
                    rel,
                    f"SHA-256 mismatch for {rel}: expected {expected_sha}, got {actual_sha}",
                    expected=expected_sha,
                    actual=actual_sha,
                )
            )
        if file_ok:
            verified_files += 1
            total_bytes += actual_len

    report["checks"]["fileIntegrity"] = integrity_ok
    report["summary"]["verifiedFileCount"] = verified_files
    report["summary"]["totalVerifiedBytes"] = total_bytes

    # If CT or SEG files are missing, skip DICOM decoding checks that require complete sets
    ct_paths = [(inst, data_dir / inst["relativePath"]) for inst in ct_meta["instances"]]
    seg_paths = [(inst, data_dir / inst["relativePath"]) for inst in seg_meta["instances"]]
    if any(not p.exists() for _, p in ct_paths) or any(not p.exists() for _, p in seg_paths):
        return report

    # 3. CT DICOM encoding, metadata, and physical regularity check
    tol = manifest["regularGrid"].get("tolerances", {})
    tol_spacing = float(tol.get("spacingMm", 1e-3))
    tol_drift = float(tol.get("lateralDriftMm", 1e-2))
    tol_iop = float(tol.get("orientationCosine", 1e-5))
    tol_seg_ipp = float(tol.get("segFrameIppMm", 1e-2))
    tol_landmark = float(tol.get("landmarkLpsMm", 1e-4))

    ct_errors_before = len(errors)
    ct_ts_set: set[str] = set()
    ct_slices: list[dict[str, Any]] = []
    expected_patient = str(manifest["case"]["patientId"])
    expected_study = str(manifest["case"]["studyInstanceUID"])
    expected_for = str(manifest["case"]["frameOfReferenceUID"])
    expected_ct_series = str(ct_meta["seriesInstanceUID"])

    for inst, fpath in ct_paths:
        rel = inst["relativePath"]
        try:
            ds = pydicom.dcmread(fpath)
        except Exception as exc:
            errors.append(_make_error("DICOM_READ_ERROR", rel, f"Failed to read CT DICOM: {exc}"))
            continue

        ts = str(ds.file_meta.TransferSyntaxUID)
        ct_ts_set.add(ts)
        if ts not in SUPPORTED_TRANSFER_SYNTAXES:
            errors.append(
                _make_error(
                    "UNSUPPORTED_TRANSFER_SYNTAX",
                    rel,
                    f"Unsupported CT TransferSyntaxUID: {ts}",
                    actual=ts,
                    supported=sorted(SUPPORTED_TRANSFER_SYNTAXES.keys()),
                )
            )
        if ts != str(inst["transferSyntaxUID"]):
            errors.append(
                _make_error(
                    "TRANSFER_SYNTAX_MISMATCH",
                    rel,
                    f"CT TransferSyntaxUID mismatch: expected {inst['transferSyntaxUID']}, got {ts}",
                    expected=str(inst["transferSyntaxUID"]),
                    actual=ts,
                )
            )
        if getattr(ds, "NumberOfFrames", None) is not None and int(ds.NumberOfFrames) > 1:
            errors.append(
                _make_error(
                    "UNSUPPORTED_MULTIFRAME_CT",
                    rel,
                    f"Multi-frame CT is not supported in P0 (NumberOfFrames={ds.NumberOfFrames}).",
                )
            )
        if (
            str(getattr(ds, "Modality", "")) != "CT"
            or str(getattr(ds, "PatientID", "")) != expected_patient
            or str(getattr(ds, "StudyInstanceUID", "")) != expected_study
            or str(getattr(ds, "SeriesInstanceUID", "")) != expected_ct_series
            or str(getattr(ds, "SOPInstanceUID", "")) != str(inst["sopInstanceUID"])
        ):
            errors.append(
                _make_error(
                    "UID_OR_METADATA_MISMATCH",
                    rel,
                    f"CT DICOM UID/metadata mismatch in {rel}.",
                )
            )
        for_uid = str(getattr(ds, "FrameOfReferenceUID", ""))
        if for_uid != expected_for:
            errors.append(
                _make_error(
                    "FRAME_OF_REFERENCE_MISMATCH",
                    rel,
                    f"CT FrameOfReferenceUID mismatch: expected {expected_for}, got {for_uid}",
                    expected=expected_for,
                    actual=for_uid,
                )
            )

        slope = float(getattr(ds, "RescaleSlope", 1.0))
        intercept = float(getattr(ds, "RescaleIntercept", 0.0))
        if not (math.isfinite(slope) and math.isfinite(intercept) and slope != 0.0):
            errors.append(
                _make_error(
                    "INVALID_RESCALE_PARAMETERS",
                    rel,
                    f"Invalid RescaleSlope={slope}, RescaleIntercept={intercept}.",
                )
            )

        ct_slices.append(
            {
                "rel": rel,
                "ds": ds,
                "sop": str(ds.SOPInstanceUID),
                "ipp": np.array([float(x) for x in ds.ImagePositionPatient], dtype=np.float64),
                "iop": np.array([float(x) for x in ds.ImageOrientationPatient], dtype=np.float64),
                "ps": (float(ds.PixelSpacing[0]), float(ds.PixelSpacing[1])),
                "rows": int(ds.Rows),
                "cols": int(ds.Columns),
                "slope": slope,
                "intercept": intercept,
            }
        )

    report["summary"]["ctTransferSyntaxes"] = sorted(ct_ts_set)
    if len(ct_slices) != len(ct_paths):
        return report

    # Verify IOP consistency and orthogonality
    iop0 = ct_slices[0]["iop"]
    row_cos = iop0[:3]
    col_cos = iop0[3:]
    if (
        abs(float(np.linalg.norm(row_cos)) - 1.0) > tol_iop
        or abs(float(np.linalg.norm(col_cos)) - 1.0) > tol_iop
        or abs(float(np.dot(row_cos, col_cos))) > tol_iop
    ):
        errors.append(
            _make_error("NON_ORTHOGONAL_IOP", ct_slices[0]["rel"], "CT ImageOrientationPatient vectors are not orthonormal.")
        )
    expected_iop = np.array(manifest["regularGrid"]["imageOrientationPatient"], dtype=np.float64)
    for s in ct_slices:
        if float(np.max(np.abs(s["iop"] - iop0))) > tol_iop or float(np.max(np.abs(s["iop"] - expected_iop))) > tol_iop:
            errors.append(
                _make_error(
                    "IOP_MISMATCH",
                    s["rel"],
                    f"CT ImageOrientationPatient mismatch in {s['rel']}.",
                    expected=expected_iop.tolist(),
                    actual=s["iop"].tolist(),
                )
            )
            break

    normal = np.cross(row_cos, col_cos)
    normal_norm = float(np.linalg.norm(normal))
    normal = normal / normal_norm if normal_norm > 0 else np.array([0.0, 0.0, 1.0], dtype=np.float64)

    # Sort CT slices strictly by physical projection onto slice normal
    ct_slices.sort(key=lambda s: float(np.dot(s["ipp"], normal)))
    projs = np.array([float(np.dot(s["ipp"], normal)) for s in ct_slices], dtype=np.float64)
    diffs = np.diff(projs)

    if len(diffs) > 0:
        min_diff = float(np.min(diffs))
        med_diff = float(np.median(diffs))
        max_dev = float(np.max(np.abs(diffs - med_diff)))
        if min_diff <= 1e-4:
            errors.append(
                _make_error(
                    "DUPLICATE_SLICE",
                    "ct",
                    f"Duplicate or zero-spacing CT slices detected (min_diff={min_diff:.6f} mm).",
                    minDiffMm=min_diff,
                )
            )
        elif max_dev > tol_spacing:
            errors.append(
                _make_error(
                    "IRREGULAR_SLICE_SPACING",
                    "ct",
                    f"Irregular CT physical slice spacing (median={med_diff:.6f} mm, max_dev={max_dev:.6f} mm > tol={tol_spacing}).",
                    medianSpacingMm=med_diff,
                    maxDeviationMm=max_dev,
                )
            )

        origin = ct_slices[0]["ipp"]
        slice_step = normal * med_diff
        max_drift = max(
            float(np.linalg.norm(s["ipp"] - (origin + i * slice_step))) for i, s in enumerate(ct_slices)
        )
        if max_drift > tol_drift:
            errors.append(
                _make_error(
                    "GANTRY_TILT_OR_DRIFT",
                    "ct",
                    f"CT slices exhibit gantry tilt or lateral drift ({max_drift:.6f} mm > tol={tol_drift}).",
                    maxLateralDriftMm=max_drift,
                )
            )
    else:
        origin = ct_slices[0]["ipp"]
        med_diff = float(manifest["regularGrid"]["spacingXYZ"][2])
        slice_step = normal * med_diff

    # Reconstruct RegularGrid & compare with manifest
    ny, nx, nz = ct_slices[0]["rows"], ct_slices[0]["cols"], len(ct_slices)
    dy, dx = ct_slices[0]["ps"]
    uniform_shape = True
    for s in ct_slices[1:]:
        if s["rows"] != ny or s["cols"] != nx:
            uniform_shape = False
            errors.append(
                _make_error(
                    "GRID_MISMATCH",
                    s["rel"],
                    f"CT slice matrix shape mismatch in {s['rel']}: expected ({ny}x{nx}), got ({s['rows']}x{s['cols']}).",
                    expected=[ny, nx],
                    actual=[s["rows"], s["cols"]],
                )
            )
            break
    for s in ct_slices[1:]:
        if abs(s["ps"][0] - dy) > tol_spacing or abs(s["ps"][1] - dx) > tol_spacing:
            errors.append(
                _make_error(
                    "GRID_MISMATCH",
                    s["rel"],
                    f"CT PixelSpacing mismatch in {s['rel']}: expected ({dy}, {dx}), got {s['ps']}.",
                    expected=[dy, dx],
                    actual=list(s["ps"]),
                )
            )
            break
    report["summary"]["ctDimensionsXYZ"] = [nx, ny, nz]
    if [nx, ny, nz] != manifest["regularGrid"]["dimensionsXYZ"]:
        errors.append(
            _make_error(
                "GRID_MISMATCH",
                "ct",
                f"CT dimensionsXYZ mismatch: expected {manifest['regularGrid']['dimensionsXYZ']}, got {[nx, ny, nz]}",
            )
        )

    voxel_to_world = np.eye(4, dtype=np.float64)
    voxel_to_world[:3, 0] = row_cos * dx
    voxel_to_world[:3, 1] = col_cos * dy
    voxel_to_world[:3, 2] = slice_step
    voxel_to_world[:3, 3] = origin

    expected_m = np.array(manifest["regularGrid"]["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    max_m_err = float(np.max(np.abs(voxel_to_world - expected_m)))
    if max_m_err > tol_drift:
        errors.append(
            _make_error(
                "GRID_MISMATCH",
                "ct",
                f"voxelToWorld matrix differs from manifest (max element diff={max_m_err:.6g}).",
                maxElementDiff=max_m_err,
            )
        )

    report["checks"]["ctEncodingAndGeometry"] = len(errors) == ct_errors_before

    if not uniform_shape or any(ts not in SUPPORTED_TRANSFER_SYNTAXES for ts in ct_ts_set):
        return report

    # Build CT HU volume [Z, Y, X] and SOP->z map
    sop_to_z: dict[str, int] = {}
    sop_to_ipp: dict[str, np.ndarray] = {}
    hu_vol = np.empty((nz, ny, nx), dtype=np.float32)
    ct_pixels_ok = True
    for z, s in enumerate(ct_slices):
        sop_to_z[s["sop"]] = z
        sop_to_ipp[s["sop"]] = s["ipp"]
        try:
            hu_vol[z] = s["ds"].pixel_array.astype(np.float32) * s["slope"] + s["intercept"]
        except Exception as exc:
            ct_pixels_ok = False
            errors.append(_make_error("DICOM_READ_ERROR", s["rel"], f"Failed to decode CT pixel data: {exc}"))
            break

    if not ct_pixels_ok:
        return report

    # 4. SEG encoding, SegmentationType == BINARY, and frame-to-CT spatial alignment
    seg_errors_before = len(errors)
    seg_inst, seg_fpath = seg_paths[0]
    seg_rel = seg_inst["relativePath"]
    try:
        seg_ds = pydicom.dcmread(seg_fpath)
    except Exception as exc:
        errors.append(_make_error("DICOM_READ_ERROR", seg_rel, f"Failed to read SEG DICOM: {exc}"))
        return report

    seg_ts = str(seg_ds.file_meta.TransferSyntaxUID)
    report["summary"]["segTransferSyntaxes"] = [seg_ts]
    if seg_ts not in SUPPORTED_TRANSFER_SYNTAXES:
        errors.append(
            _make_error(
                "UNSUPPORTED_TRANSFER_SYNTAX",
                seg_rel,
                f"Unsupported SEG TransferSyntaxUID: {seg_ts}",
                actual=seg_ts,
                supported=sorted(SUPPORTED_TRANSFER_SYNTAXES.keys()),
            )
        )
    if seg_ts != str(seg_inst["transferSyntaxUID"]):
        errors.append(
            _make_error(
                "TRANSFER_SYNTAX_MISMATCH",
                seg_rel,
                f"SEG TransferSyntaxUID mismatch: expected {seg_inst['transferSyntaxUID']}, got {seg_ts}",
                expected=str(seg_inst["transferSyntaxUID"]),
                actual=seg_ts,
            )
        )

    seg_type = str(getattr(seg_ds, "SegmentationType", ""))
    report["summary"]["segSegmentationType"] = seg_type
    if seg_type != "BINARY":
        errors.append(
            _make_error(
                "UNSUPPORTED_SEGMENTATION_TYPE",
                seg_rel,
                f"SEG SegmentationType must be BINARY; got '{seg_type}'.",
                expected="BINARY",
                actual=seg_type,
            )
        )
    if (
        str(getattr(seg_ds, "Modality", "")) != "SEG"
        or str(getattr(seg_ds, "SeriesInstanceUID", "")) != str(seg_meta["seriesInstanceUID"])
        or str(getattr(seg_ds, "SOPInstanceUID", "")) != str(seg_inst["sopInstanceUID"])
    ):
        errors.append(_make_error("UID_OR_METADATA_MISMATCH", seg_rel, f"SEG UID/metadata mismatch in {seg_rel}."))

    seg_for = str(getattr(seg_ds, "FrameOfReferenceUID", ""))
    if seg_for != expected_for:
        errors.append(
            _make_error(
                "SEG_SPATIAL_MISMATCH",
                seg_rel,
                f"SEG FrameOfReferenceUID mismatch: expected {expected_for}, got {seg_for}",
                expected=expected_for,
                actual=seg_for,
            )
        )
    if int(seg_ds.Rows) != ny or int(seg_ds.Columns) != nx:
        errors.append(
            _make_error(
                "SEG_SPATIAL_MISMATCH",
                seg_rel,
                f"SEG matrix shape ({seg_ds.Rows}x{seg_ds.Columns}) does not match CT ({ny}x{nx}).",
            )
        )

    shared = seg_ds.SharedFunctionalGroupsSequence[0]
    seg_iop = np.array([float(x) for x in shared.PlaneOrientationSequence[0].ImageOrientationPatient], dtype=np.float64)
    seg_ps = (
        float(shared.PixelMeasuresSequence[0].PixelSpacing[0]),
        float(shared.PixelMeasuresSequence[0].PixelSpacing[1]),
    )
    if float(np.max(np.abs(seg_iop - iop0))) > tol_iop:
        errors.append(
            _make_error("SEG_SPATIAL_MISMATCH", seg_rel, "SEG shared ImageOrientationPatient does not match CT.")
        )
    if abs(seg_ps[0] - dy) > tol_spacing or abs(seg_ps[1] - dx) > tol_spacing:
        errors.append(
            _make_error(
                "SEG_SPATIAL_MISMATCH",
                seg_rel,
                f"SEG PixelSpacing {seg_ps} does not match CT ({dy}, {dx}).",
            )
        )

    if seg_type != "BINARY" or seg_ts not in SUPPORTED_TRANSFER_SYNTAXES:
        return report

    try:
        seg_arr = seg_ds.pixel_array
    except Exception as exc:
        errors.append(_make_error("DICOM_READ_ERROR", seg_rel, f"Failed to decode SEG pixel data: {exc}"))
        return report

    if seg_arr.ndim == 2:
        seg_arr = seg_arr[np.newaxis, :, :]

    seg_nums_present = [int(s.SegmentNumber) for s in seg_ds.SegmentSequence]
    masks: dict[int, np.ndarray] = {sn: np.zeros((nz, ny, nx), dtype=np.uint8) for sn in seg_nums_present}
    seen_seg_sop: set[tuple[int, str]] = set()

    for fi, fg in enumerate(seg_ds.PerFrameFunctionalGroupsSequence):
        sn = int(fg.SegmentIdentificationSequence[0].ReferencedSegmentNumber)
        if sn not in masks:
            errors.append(
                _make_error(
                    "SEG_UNDEFINED_SEGMENT_NUMBER",
                    seg_rel,
                    f"SEG frame {fi} references undefined SegmentNumber {sn}.",
                    frameIndex=fi,
                    segmentNumber=sn,
                    definedSegments=sorted(masks.keys()),
                )
            )
            continue
        deriv_seq = getattr(fg, "DerivationImageSequence", None)
        ref_sop = ""
        if deriv_seq and getattr(deriv_seq[0], "SourceImageSequence", None):
            ref_sop = str(deriv_seq[0].SourceImageSequence[0].ReferencedSOPInstanceUID)
        if ref_sop not in sop_to_z:
            errors.append(
                _make_error(
                    "SEG_DANGLING_SOURCE_REF",
                    seg_rel,
                    f"SEG frame {fi} (segment #{sn}) references unknown CT SOPInstanceUID '{ref_sop}'.",
                    frameIndex=fi,
                    segmentNumber=sn,
                    referencedSOPInstanceUID=ref_sop,
                )
            )
            continue
        if (sn, ref_sop) in seen_seg_sop:
            errors.append(
                _make_error(
                    "SEG_DUPLICATE_FRAME",
                    seg_rel,
                    f"Duplicate SEG frame for segment #{sn} and CT SOPInstanceUID '{ref_sop}'.",
                    frameIndex=fi,
                    segmentNumber=sn,
                    referencedSOPInstanceUID=ref_sop,
                )
            )
            continue
        seen_seg_sop.add((sn, ref_sop))

        f_ipp = np.array([float(x) for x in fg.PlanePositionSequence[0].ImagePositionPatient], dtype=np.float64)
        pos_err = float(np.linalg.norm(f_ipp - sop_to_ipp[ref_sop]))
        if pos_err > tol_seg_ipp:
            errors.append(
                _make_error(
                    "SEG_FRAME_POSITION_MISMATCH",
                    seg_rel,
                    f"SEG frame {fi} IPP differs from referenced CT slice by {pos_err:.6f} mm (> {tol_seg_ipp} mm).",
                    frameIndex=fi,
                    segmentNumber=sn,
                    positionErrorMm=pos_err,
                )
            )
            continue

        z = sop_to_z[ref_sop]
        masks[sn][z] = (seg_arr[fi] > 0).astype(np.uint8)

    report["checks"]["segEncodingAndAlignment"] = len(errors) == seg_errors_before

    # 5. Segment voxel counts, bounding boxes, and overlaps
    seg_stat_errors_before = len(errors)
    verified_segments = 0
    for expected_seg in manifest["segments"]:
        sn = int(expected_seg["segmentNumber"])
        if sn not in masks:
            errors.append(
                _make_error("SEGMENT_VOXEL_MISMATCH", f"segment#{sn}", f"Expected segment #{sn} missing from SEG.")
            )
            continue
        m = masks[sn]
        actual_vox = int((m > 0).sum())
        expected_vox = int(expected_seg["voxelCount"])
        if actual_vox != expected_vox:
            errors.append(
                _make_error(
                    "SEGMENT_VOXEL_MISMATCH",
                    f"segment#{sn}",
                    f"Segment #{sn} ({expected_seg['segmentLabel']}) voxel count mismatch: expected {expected_vox}, got {actual_vox}.",
                    expected=expected_vox,
                    actual=actual_vox,
                )
            )
            continue
        if actual_vox > 0:
            coords = np.argwhere(m > 0)
            zmin, ymin, xmin = coords.min(axis=0).tolist()
            zmax, ymax, xmax = (coords.max(axis=0) + 1).tolist()
            exp_bb = expected_seg["boundingBoxXYZHalfOpen"]
            if [xmin, ymin, zmin] != exp_bb["minXYZ"] or [xmax, ymax, zmax] != exp_bb["maxXYZ"]:
                errors.append(
                    _make_error(
                        "SEGMENT_BBOX_MISMATCH",
                        f"segment#{sn}",
                        f"Segment #{sn} bounding box mismatch.",
                        expected=exp_bb,
                        actual={"minXYZ": [xmin, ymin, zmin], "maxXYZ": [xmax, ymax, zmax]},
                    )
                )
                continue
        verified_segments += 1

    for expected_ov in manifest.get("segmentOverlaps", []):
        a, b = int(expected_ov["segmentNumbers"][0]), int(expected_ov["segmentNumbers"][1])
        if a not in masks or b not in masks:
            continue
        actual_ov = int(np.logical_and(masks[a] > 0, masks[b] > 0).sum())
        expected_ov_vox = int(expected_ov["overlapVoxelCount"])
        if actual_ov != expected_ov_vox:
            errors.append(
                _make_error(
                    "OVERLAP_MISMATCH",
                    f"overlap#{a}-{b}",
                    f"Overlap between segments #{a} and #{b} mismatch: expected {expected_ov_vox}, got {actual_ov}.",
                    expected=expected_ov_vox,
                    actual=actual_ov,
                )
            )

    report["summary"]["verifiedSegmentCount"] = verified_segments
    report["checks"]["segmentsAndOverlaps"] = len(errors) == seg_stat_errors_before

    # 6. Landmark verification
    lm_errors_before = len(errors)
    verified_landmarks = 0
    for lm in manifest.get("landmarks", []):
        lid = str(lm["id"])
        x, y, z = [int(v) for v in lm["voxelXYZ"]]
        actual_lps = (voxel_to_world @ np.array([x, y, z, 1.0], dtype=np.float64))[:3]
        expected_lps = np.array(lm["lpsMm"], dtype=np.float64)
        lps_err = float(np.linalg.norm(actual_lps - expected_lps))
        actual_hu = float(hu_vol[z, y, x])
        expected_hu = float(lm["hu"])
        actual_members = sorted(sn for sn, m in masks.items() if m[z, y, x] > 0)
        expected_members = sorted(int(sn) for sn in lm["segmentNumbers"])

        if lps_err > tol_landmark or abs(actual_hu - expected_hu) > 1e-3 or actual_members != expected_members:
            errors.append(
                _make_error(
                    "LANDMARK_MISMATCH",
                    f"landmark:{lid}",
                    f"Landmark '{lid}' mismatch at voxel {[x, y, z]}.",
                    expected={"lpsMm": lm["lpsMm"], "hu": expected_hu, "segmentNumbers": expected_members},
                    actual={
                        "lpsMm": [round(float(v), 6) for v in actual_lps],
                        "hu": actual_hu,
                        "segmentNumbers": actual_members,
                    },
                )
            )
        else:
            verified_landmarks += 1

    report["summary"]["verifiedLandmarkCount"] = verified_landmarks
    report["checks"]["landmarks"] = len(errors) == lm_errors_before

    if not errors and all(report["checks"].values()):
        report["status"] = "pass"
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify a local TCIA CRLM CT + BINARY SEG directory against manifest.json."
    )
    parser.add_argument("--dir", required=True, type=pathlib.Path, help="Local directory containing fetched ct/ and seg/ DICOM files.")
    parser.add_argument("--manifest", type=pathlib.Path, default=DEFAULT_MANIFEST, help="Path to manifest.json.")
    parser.add_argument("--policy", type=pathlib.Path, default=DEFAULT_POLICY, help="Path to blind-eval-policy.json.")
    parser.add_argument("--report", type=pathlib.Path, default=None, help="Optional path to write JSON verification report.")
    args = parser.parse_args(argv)

    report = verify_directory(
        data_dir=args.dir,
        manifest_path=args.manifest,
        policy_path=args.policy,
    )
    payload = json.dumps(report, indent=2, ensure_ascii=False)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(payload + "\n", encoding="utf-8")
    print(payload)
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
