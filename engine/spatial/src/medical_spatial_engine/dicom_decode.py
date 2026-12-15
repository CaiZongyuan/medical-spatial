"""Deterministic DICOM CT + Multi-Frame BINARY SEG pairing decoder.

Implements Medical Spatial M0 spatial & storage invariants (docs/plan.md §5.3–5.4):
- Reconstructs single-frame axial/orthogonal CT strictly by physical projection of
  ImagePositionPatient onto cross(row_cos, col_cos), never by InstanceNumber or filename.
- Preserves raw integer samples in C-contiguous little-endian [z, y, x] (x-fastest)
  together with per-slice RescaleSlope/RescaleIntercept for on-demand HU evaluation.
- Decodes multi-frame BINARY DICOM SEG in arbitrary frame order with sparse omitted
  empty slices (zero-filled) and arbitrary overlapping segments into independent masks.
- Computes canonical logical mask SHA-256 digests independent of physical encoding
  (global Z order, X-fastest LSB-first bit-packed rows with zero-padded tail bits).
- Explicitly distinguishes SPATIAL_MISMATCH vs UNSUPPORTED_FORMAT vs INVALID_ARGUMENT
  and never leaks local filesystem paths in public reports or error messages.
"""

from __future__ import annotations

import errno
import hashlib
import json
import math
import os
import pathlib
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import numpy as np
import pydicom

from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    DEFAULT_MAX_ALLOCATION_BYTES,
    SCHEMA_VERSION,
    check_schema_version,
)

SUPPORTED_TRANSFER_SYNTAXES: dict[str, str] = {
    "1.2.840.10008.1.2": "Implicit VR Little Endian",
    "1.2.840.10008.1.2.1": "Explicit VR Little Endian",
    "1.2.840.10008.1.2.2": "Explicit VR Big Endian",
    "1.2.840.10008.1.2.5": "RLE Lossless",
}

ENHANCED_CT_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.2.1"
SEG_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.66.4"

DEFAULT_TOLERANCE_SPACING_MM = 1e-3
DEFAULT_TOLERANCE_LATERAL_DRIFT_MM = 1e-2
DEFAULT_TOLERANCE_IOP = 1e-5
DEFAULT_TOLERANCE_SEG_IPP_MM = 1e-2
DEFAULT_TOLERANCE_FOV_MM = 1e-4
DUPLICATE_SLICE_EPSILON_MM = 1e-4
MAX_SAMPLE_VOXELS = 256

_WINDOWS_PATH_RE = re.compile(r"(?:^|[\s\"'`(])([A-Za-z]:\\[^\s\"'`)]+)")
_UNC_PATH_RE = re.compile(r"\\\\[A-Za-z0-9._-]+\\[^\s\"'`)]+")
_POSIX_PATH_RE = re.compile(r"/(?:Users|home|root|var|tmp|opt|etc|usr)/[^\s\"'`)]+")


def contains_local_filesystem_path(text: str) -> bool:
    return bool(
        _WINDOWS_PATH_RE.search(text)
        or _UNC_PATH_RE.search(text)
        or _POSIX_PATH_RE.search(text)
    )


def sanitize_public_text(text: str, fallback: str) -> str:
    cleaned = text.strip()
    if not cleaned or contains_local_filesystem_path(cleaned):
        return fallback
    return cleaned


class DicomDecodeError(Exception):
    """Structured DICOM decode/pairing error with redacted public messages."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        suggestions: list[str] | None = None,
    ) -> None:
        safe_message = sanitize_public_text(
            message,
            f"DICOM pairing probe failed with {code}.",
        )
        super().__init__(safe_message)
        self.code = code
        self.message = safe_message
        self.details = details
        self.retryable = retryable
        self.suggestions = suggestions

    def to_error_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.details is not None:
            payload["details"] = self.details
        if self.suggestions is not None:
            payload["suggestions"] = self.suggestions
        return payload


def _norm_zero(value: float) -> float:
    return 0.0 if value == 0.0 else float(value)


def _round_list(values: list[float], digits: int = 8) -> list[float]:
    return [_norm_zero(round(float(v), digits)) for v in values]


def _sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _atomic_write_bytes(target: pathlib.Path, data: bytes) -> str:
    tmp_path = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tmp_path.open("wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            raise DicomDecodeError(
                "LIMIT_EXCEEDED",
                "Insufficient disk space (ENOSPC) while writing decoded binary output.",
                details={"errno": "ENOSPC", "stage": "worker_output"},
                retryable=True,
                suggestions=[
                    "Free disk space in the workspace staging directory and retry.",
                ],
            ) from exc
        raise DicomDecodeError(
            "WORKER_FAILED",
            "Failed to write decoded binary output to staging directory.",
            details={"osError": type(exc).__name__},
            retryable=True,
        ) from exc
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
    return _sha256_bytes(data)


def _atomic_write_json(target: pathlib.Path, payload: dict[str, Any]) -> None:
    encoded = (json.dumps(payload, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    _atomic_write_bytes(target, encoded)


def _resolve_authorized_path(
    raw_path: str | pathlib.Path,
    *,
    allowed_root: str | pathlib.Path | None,
    label: str,
    extra_roots: list[tuple[str, str | pathlib.Path]] | None = None,
) -> pathlib.Path:
    if isinstance(raw_path, str):
        if not raw_path.strip():
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"{label} must be a non-empty path.",
            )
        path_obj = pathlib.Path(raw_path)
    else:
        path_obj = raw_path

    try:
        resolved = path_obj.resolve()
    except OSError as exc:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"Unable to resolve {label}.",
            details={"field": label, "osError": type(exc).__name__},
        ) from exc

    boundary_roots: list[tuple[str, str | pathlib.Path]] = []
    env_root = os.environ.get("MS_WORKER_ALLOWED_ROOT")
    if env_root and env_root.strip():
        boundary_roots.append(("MS_WORKER_ALLOWED_ROOT", env_root.strip()))
    if allowed_root is not None:
        boundary_roots.append(("allowedRoot", allowed_root))
    if extra_roots:
        boundary_roots.extend(extra_roots)

    for root_label, raw_root in boundary_roots:
        try:
            resolved_root = pathlib.Path(raw_root).resolve()
        except OSError as exc:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"Unable to resolve {root_label} directory.",
                details={"osError": type(exc).__name__},
            ) from exc

        if not resolved.is_relative_to(resolved_root):
            raise DicomDecodeError(
                "PERMISSION_DENIED",
                f"{label} falls outside the authorized root directory.",
                details={"field": label, "boundary": root_label},
                suggestions=["Supply paths located within the configured authorized root."],
            )

    return resolved


def _parse_finite_vector(raw: Any, expected_len: int, tag_name: str, context: str) -> np.ndarray:
    if raw is None:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"Missing required DICOM tag {tag_name} in {context}.",
            details={"tag": tag_name, "context": context},
        )
    try:
        values = [float(v) for v in raw]
    except (TypeError, ValueError) as exc:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"Invalid numeric values for DICOM tag {tag_name} in {context}.",
            details={"tag": tag_name, "context": context},
        ) from exc

    if len(values) != expected_len or any(not math.isfinite(v) for v in values):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"DICOM tag {tag_name} in {context} must contain {expected_len} finite numbers.",
            details={"tag": tag_name, "context": context, "length": len(values)},
        )
    return np.array(values, dtype=np.float64)


def _require_non_empty_uid(ds: pydicom.Dataset, attr: str, context: str, *, spatial: bool = False) -> str:
    value = str(getattr(ds, attr, "") or "").strip()
    if not value:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH" if spatial else "INVALID_ARGUMENT",
            f"Missing required DICOM identifier {attr} in {context}.",
            details={"tag": attr, "context": context},
        )
    return value


def _resolve_ct_dtype(bits_allocated: int, pixel_representation: int) -> tuple[str, np.dtype[Any], int]:
    if bits_allocated == 16 and pixel_representation == 1:
        return "int16", np.dtype("<i2"), 2
    if bits_allocated == 16 and pixel_representation == 0:
        return "uint16", np.dtype("<u2"), 2
    if bits_allocated == 8 and pixel_representation == 0:
        return "uint8", np.dtype("<u1"), 1
    raise DicomDecodeError(
        "UNSUPPORTED_FORMAT",
        (
            f"Unsupported CT pixel layout: BitsAllocated={bits_allocated}, "
            f"PixelRepresentation={pixel_representation}."
        ),
        details={
            "reason": "UNSUPPORTED_PIXEL_LAYOUT",
            "bitsAllocated": bits_allocated,
            "pixelRepresentation": pixel_representation,
        },
        suggestions=["Provide single-sample 8-bit unsigned or 16-bit integer CT slices."],
    )


def compute_canonical_logical_mask_sha256(mask_zyx: np.ndarray) -> str:
    """Compute D05 canonical logical mask SHA-256 independent of physical encoding.

    Per docs/plan.md §7.2:
    - Global Z order (0..nz-1)
    - Each non-empty slice is packed row-by-row along X in LSB-first bit order with
      trailing partial-byte bits zero-padded (matching np.packbits(..., axis=1, bitorder='little')).
    - Empty slices use a fixed canonical empty-slice digest independent of bbox/compression.
    """
    if mask_zyx.ndim != 3:
        raise ValueError("mask_zyx must be a 3D [z, y, x] array.")
    nz, ny, nx = mask_zyx.shape
    empty_token = hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()
    prefix = f"bit-slice-v1\0{ny}x{nx}\0".encode("ascii")

    slice_digests: list[str] = []
    for z in range(nz):
        plane = mask_zyx[z]
        if not np.any(plane):
            slice_digests.append(empty_token)
        else:
            packed = np.packbits((plane > 0).astype(np.uint8, copy=False), axis=1, bitorder="little")
            h = hashlib.sha256(prefix)
            h.update(packed.tobytes(order="C"))
            slice_digests.append(h.hexdigest())

    canonical_doc = json.dumps(
        {
            "version": 1,
            "dimensionsXYZ": [int(nx), int(ny), int(nz)],
            "sliceDigests": slice_digests,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(canonical_doc).hexdigest()


@dataclass
class _CtSliceRecord:
    dataset: pydicom.Dataset
    source_file_name: str
    source_byte_length: int
    source_sha256: str
    sop_uid: str
    series_uid: str
    study_uid: str
    frame_of_reference_uid: str
    patient_id: str | None
    transfer_syntax_uid: str
    instance_number: int | None
    ipp: np.ndarray
    iop: np.ndarray
    pixel_spacing_yx: tuple[float, float]
    rows: int
    cols: int
    dtype_name: str
    np_dtype: np.dtype[Any]
    bytes_per_voxel: int
    rescale_slope: float
    rescale_intercept: float
    slice_thickness_mm: float | None


def _read_ct_series(
    ct_dir: pathlib.Path,
    *,
    max_allocation_bytes: int,
) -> tuple[
    np.ndarray,
    dict[str, Any],
    dict[str, int],
    dict[str, np.ndarray],
    list[tuple[float, float]],
    np.ndarray,
    np.ndarray,
    tuple[float, float],
    list[dict[str, Any]],
]:
    if not ct_dir.exists() or not ct_dir.is_dir():
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "CT input directory does not exist or is not a directory.",
            details={"field": "ctDir"},
        )

    candidate_files = sorted(p for p in ct_dir.iterdir() if p.is_file())
    if len(candidate_files) < 2:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"CT input directory must contain at least 2 single-frame DICOM slices (found {len(candidate_files)}).",
            details={"foundFileCount": len(candidate_files)},
            suggestions=["Provide a directory containing a complete single-frame 3D CT DICOM series."],
        )

    records: list[_CtSliceRecord] = []
    seen_sops: set[str] = set()

    for idx, fpath in enumerate(candidate_files):
        ctx = f"ct-file[{idx}]"
        try:
            resolved_file = fpath.resolve()
        except OSError as exc:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"Unable to resolve DICOM file at {ctx}.",
                details={"context": ctx, "errorType": type(exc).__name__},
            ) from exc
        if not resolved_file.is_relative_to(ct_dir):
            raise DicomDecodeError(
                "PERMISSION_DENIED",
                f"DICOM file at {ctx} escapes the authorized CT input directory.",
                details={"context": ctx, "reason": "SYMLINK_ESCAPE"},
            )
        try:
            ds = pydicom.dcmread(resolved_file, force=False)
        except Exception as exc:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"Failed to read DICOM file at {ctx}.",
                details={"context": ctx, "errorType": type(exc).__name__},
            ) from exc

        ts_uid = str(getattr(getattr(ds, "file_meta", None), "TransferSyntaxUID", "") or "").strip()
        if ts_uid not in SUPPORTED_TRANSFER_SYNTAXES:
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                f"Unsupported CT TransferSyntaxUID '{ts_uid or '<missing>'}' in {ctx}.",
                details={
                    "reason": "UNSUPPORTED_TRANSFER_SYNTAX",
                    "modality": "CT",
                    "transferSyntaxUID": ts_uid or None,
                    "supportedTransferSyntaxes": sorted(SUPPORTED_TRANSFER_SYNTAXES.keys()),
                },
                suggestions=[
                    "Provide uncompressed Explicit/Implicit VR Little/Big Endian or RLE Lossless DICOM CT."
                ],
            )

        sop_class_uid = str(getattr(ds, "SOPClassUID", "") or "").strip()
        num_frames_raw = getattr(ds, "NumberOfFrames", None)
        num_frames = int(num_frames_raw) if num_frames_raw is not None and str(num_frames_raw).strip() != "" else 1
        if sop_class_uid == ENHANCED_CT_SOP_CLASS_UID or num_frames > 1:
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                f"Enhanced or multi-frame CT is not supported in P0 (NumberOfFrames={num_frames}).",
                details={
                    "reason": "UNSUPPORTED_MULTIFRAME_CT",
                    "sopClassUID": sop_class_uid,
                    "numberOfFrames": num_frames,
                },
                suggestions=["Provide single-frame CT DICOM instances (SOPClassUID 1.2.840.10008.5.1.4.1.1.2)."],
            )

        modality = str(getattr(ds, "Modality", "") or "").strip()
        if modality != "CT":
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                f"Expected CT modality in ctDir; got '{modality or '<missing>'}'.",
                details={"reason": "UNSUPPORTED_MODALITY", "actualModality": modality or None},
            )

        samples_per_pixel = int(getattr(ds, "SamplesPerPixel", 1))
        photometric = str(getattr(ds, "PhotometricInterpretation", "MONOCHROME2") or "").strip()
        if samples_per_pixel != 1 or photometric not in ("MONOCHROME1", "MONOCHROME2"):
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                f"Unsupported CT photometric layout (SamplesPerPixel={samples_per_pixel}, PhotometricInterpretation={photometric}).",
                details={
                    "reason": "UNSUPPORTED_PHOTOMETRIC_INTERPRETATION",
                    "samplesPerPixel": samples_per_pixel,
                    "photometricInterpretation": photometric,
                },
            )

        bits_allocated = int(getattr(ds, "BitsAllocated", 0))
        pixel_repr = int(getattr(ds, "PixelRepresentation", -1))
        dtype_name, np_dtype, bytes_per_voxel = _resolve_ct_dtype(bits_allocated, pixel_repr)

        sop_uid = _require_non_empty_uid(ds, "SOPInstanceUID", ctx)
        if sop_uid in seen_sops:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"Duplicate CT SOPInstanceUID '{sop_uid}' encountered in ctDir.",
                details={"reason": "DUPLICATE_CT_SOP_INSTANCE_UID", "sopInstanceUID": sop_uid},
            )
        seen_sops.add(sop_uid)

        series_uid = _require_non_empty_uid(ds, "SeriesInstanceUID", ctx)
        study_uid = _require_non_empty_uid(ds, "StudyInstanceUID", ctx)
        for_uid = _require_non_empty_uid(ds, "FrameOfReferenceUID", ctx, spatial=True)

        ipp = _parse_finite_vector(getattr(ds, "ImagePositionPatient", None), 3, "ImagePositionPatient", ctx)
        iop = _parse_finite_vector(getattr(ds, "ImageOrientationPatient", None), 6, "ImageOrientationPatient", ctx)
        ps = _parse_finite_vector(getattr(ds, "PixelSpacing", None), 2, "PixelSpacing", ctx)
        if ps[0] <= 0.0 or ps[1] <= 0.0:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"CT PixelSpacing must be strictly positive in {ctx}.",
                details={"pixelSpacing": ps.tolist()},
            )

        rows = int(getattr(ds, "Rows", 0))
        cols = int(getattr(ds, "Columns", 0))
        if rows <= 0 or cols <= 0:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"CT Rows and Columns must be positive integers in {ctx}.",
                details={"rows": rows, "columns": cols},
            )

        try:
            slope = float(getattr(ds, "RescaleSlope", 1.0))
            intercept = float(getattr(ds, "RescaleIntercept", 0.0))
        except (TypeError, ValueError) as exc:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"Invalid RescaleSlope/RescaleIntercept in {ctx}.",
                details={"sopInstanceUID": sop_uid},
            ) from exc

        if not (math.isfinite(slope) and math.isfinite(intercept) and slope != 0.0):
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"Invalid CT rescale parameters in {sop_uid}: slope={slope}, intercept={intercept}.",
                details={"sopInstanceUID": sop_uid, "rescaleSlope": slope, "rescaleIntercept": intercept},
            )

        inst_num_raw = getattr(ds, "InstanceNumber", None)
        inst_num: int | None = None
        if inst_num_raw is not None and str(inst_num_raw).strip() != "":
            try:
                inst_num = int(inst_num_raw)
            except (TypeError, ValueError):
                inst_num = None

        st_raw = getattr(ds, "SliceThickness", None)
        st_mm: float | None = None
        if st_raw is not None and str(st_raw).strip() != "":
            try:
                st_val = float(st_raw)
                if math.isfinite(st_val) and st_val > 0.0:
                    st_mm = st_val
            except (TypeError, ValueError):
                st_mm = None

        pid_raw = str(getattr(ds, "PatientID", "") or "").strip()
        records.append(
            _CtSliceRecord(
                dataset=ds,
                source_file_name=fpath.name,
                source_byte_length=int(resolved_file.stat().st_size),
                source_sha256=_sha256_file(resolved_file),
                sop_uid=sop_uid,
                series_uid=series_uid,
                study_uid=study_uid,
                frame_of_reference_uid=for_uid,
                patient_id=pid_raw or None,
                transfer_syntax_uid=ts_uid,
                instance_number=inst_num,
                ipp=ipp,
                iop=iop,
                pixel_spacing_yx=(float(ps[0]), float(ps[1])),
                rows=rows,
                cols=cols,
                dtype_name=dtype_name,
                np_dtype=np_dtype,
                bytes_per_voxel=bytes_per_voxel,
                rescale_slope=slope,
                rescale_intercept=intercept,
                slice_thickness_mm=st_mm,
            )
        )

    # Validate series-level spatial and encoding consistency before sorting
    ref = records[0]
    row_cos = ref.iop[:3]
    col_cos = ref.iop[3:]
    if (
        abs(float(np.linalg.norm(row_cos)) - 1.0) > DEFAULT_TOLERANCE_IOP
        or abs(float(np.linalg.norm(col_cos)) - 1.0) > DEFAULT_TOLERANCE_IOP
        or abs(float(np.dot(row_cos, col_cos))) > DEFAULT_TOLERANCE_IOP
    ):
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "CT ImageOrientationPatient direction cosines are not orthonormal.",
            details={"reason": "NON_ORTHOGONAL_IOP", "imageOrientationPatient": ref.iop.tolist()},
        )

    for rec in records[1:]:
        if rec.frame_of_reference_uid != ref.frame_of_reference_uid:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                "CT series contains multiple FrameOfReferenceUID values.",
                details={
                    "reason": "MULTIPLE_FRAME_OF_REFERENCE",
                    "expectedFrameOfReferenceUID": ref.frame_of_reference_uid,
                    "actualFrameOfReferenceUID": rec.frame_of_reference_uid,
                    "sopInstanceUID": rec.sop_uid,
                },
            )
        if rec.study_uid != ref.study_uid or rec.series_uid != ref.series_uid:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                "CT directory mixes multiple StudyInstanceUID or SeriesInstanceUID values.",
                details={
                    "reason": "MULTIPLE_SERIES_IN_CT_DIR",
                    "expectedSeriesInstanceUID": ref.series_uid,
                    "actualSeriesInstanceUID": rec.series_uid,
                    "sopInstanceUID": rec.sop_uid,
                },
            )
        if rec.rows != ref.rows or rec.cols != ref.cols:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"CT slice matrix dimensions mismatch: expected ({ref.rows}x{ref.cols}), got ({rec.rows}x{rec.cols}).",
                details={
                    "reason": "CT_SLICE_MATRIX_MISMATCH",
                    "expectedRowsCols": [ref.rows, ref.cols],
                    "actualRowsCols": [rec.rows, rec.cols],
                    "sopInstanceUID": rec.sop_uid,
                },
            )
        if (
            abs(rec.pixel_spacing_yx[0] - ref.pixel_spacing_yx[0]) > DEFAULT_TOLERANCE_SPACING_MM
            or abs(rec.pixel_spacing_yx[1] - ref.pixel_spacing_yx[1]) > DEFAULT_TOLERANCE_SPACING_MM
        ):
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                "CT slices have inconsistent PixelSpacing values.",
                details={
                    "reason": "CT_PIXEL_SPACING_MISMATCH",
                    "expectedPixelSpacing": list(ref.pixel_spacing_yx),
                    "actualPixelSpacing": list(rec.pixel_spacing_yx),
                    "sopInstanceUID": rec.sop_uid,
                },
            )
        if float(np.max(np.abs(rec.iop - ref.iop))) > DEFAULT_TOLERANCE_IOP:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                "CT slices exhibit ImageOrientationPatient change across slices.",
                details={
                    "reason": "IOP_CHANGE_DETECTED",
                    "expectedIOP": ref.iop.tolist(),
                    "actualIOP": rec.iop.tolist(),
                    "sopInstanceUID": rec.sop_uid,
                },
            )
        if rec.dtype_name != ref.dtype_name:
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                "CT series mixes incompatible pixel integer bit depths/signedness across slices.",
                details={
                    "reason": "MIXED_CT_PIXEL_DTYPE",
                    "expectedDtype": ref.dtype_name,
                    "actualDtype": rec.dtype_name,
                    "sopInstanceUID": rec.sop_uid,
                },
            )

    # Original physical FOV bounds from unsorted source slices before sorting/reconstruction
    dy, dx = ref.pixel_spacing_yx
    ny, nx, nz = ref.rows, ref.cols, len(records)
    orig_corners: list[np.ndarray] = []
    for rec in records:
        for cx in (0, nx - 1):
            for cy in (0, ny - 1):
                orig_corners.append(rec.ipp + cx * dx * row_cos + cy * dy * col_cos)
    orig_corners_arr = np.stack(orig_corners, axis=0)
    orig_min_lps = orig_corners_arr.min(axis=0)
    orig_max_lps = orig_corners_arr.max(axis=0)

    # Sort strictly by physical projection onto slice normal = cross(row_cos, col_cos)
    normal = np.cross(row_cos, col_cos)
    normal_norm = float(np.linalg.norm(normal))
    if normal_norm <= AFFINE_SINGULARITY_EPSILON:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "CT slice normal vector is degenerate.",
            details={"reason": "DEGENERATE_SLICE_NORMAL"},
        )
    normal = normal / normal_norm

    records.sort(key=lambda r: (float(np.dot(r.ipp, normal)), r.sop_uid))
    projs = np.array([float(np.dot(r.ipp, normal)) for r in records], dtype=np.float64)
    diffs = np.diff(projs)

    min_diff = float(np.min(diffs))
    max_diff = float(np.max(diffs))
    med_diff = float(np.median(diffs))

    if min_diff <= DUPLICATE_SLICE_EPSILON_MM:
        dup_indices = [int(i) for i, d in enumerate(diffs) if float(d) <= DUPLICATE_SLICE_EPSILON_MM]
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            f"Duplicate CT slice physical position detected (min spacing {min_diff:.6f} mm).",
            details={
                "reason": "DUPLICATE_SLICE_POSITION",
                "minSpacingMm": min_diff,
                "duplicateSlicePairs": [
                    [records[i].sop_uid, records[i + 1].sop_uid] for i in dup_indices[:5]
                ],
            },
        )

    max_dev = float(np.max(np.abs(diffs - med_diff)))
    if max_dev > DEFAULT_TOLERANCE_SPACING_MM:
        # Distinguish integer-multiple missing slice gap vs genuinely irregular spacing
        ratios = diffs / min_diff
        nearest_ints = np.rint(ratios)
        gap_residuals = np.abs(diffs - nearest_ints * min_diff)
        is_missing_gap = bool(
            np.all(nearest_ints >= 1.0)
            and np.any(nearest_ints >= 2.0)
            and float(np.max(gap_residuals)) <= DEFAULT_TOLERANCE_SPACING_MM
        )
        if is_missing_gap:
            gap_indices = [int(i) for i, k in enumerate(nearest_ints) if k >= 2.0]
            missing_est = int(np.sum(nearest_ints - 1.0))
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"Missing CT slice gap detected (nominal step {min_diff:.6f} mm, estimated missing slices: {missing_est}).",
                details={
                    "reason": "MISSING_SLICE_GAP",
                    "nominalSpacingMm": min_diff,
                    "maxStepMm": max_diff,
                    "gapAfterSortedIndices": gap_indices,
                    "estimatedMissingSlices": missing_est,
                },
            )
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            f"Irregular CT physical slice spacing detected (median {med_diff:.6f} mm, max deviation {max_dev:.6f} mm).",
            details={
                "reason": "IRREGULAR_SLICE_SPACING",
                "medianSpacingMm": med_diff,
                "minSpacingMm": min_diff,
                "maxSpacingMm": max_diff,
                "maxDeviationMm": max_dev,
                "toleranceMm": DEFAULT_TOLERANCE_SPACING_MM,
            },
        )

    origin = records[0].ipp
    slice_step = normal * med_diff
    drifts = [
        float(np.linalg.norm(rec.ipp - (origin + idx * slice_step)))
        for idx, rec in enumerate(records)
    ]
    max_drift = max(drifts)
    if max_drift > DEFAULT_TOLERANCE_LATERAL_DRIFT_MM:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            f"CT slices exhibit gantry tilt or lateral drift ({max_drift:.6f} mm > {DEFAULT_TOLERANCE_LATERAL_DRIFT_MM} mm).",
            details={
                "reason": "GANTRY_TILT_OR_LATERAL_DRIFT",
                "maxLateralDriftMm": max_drift,
                "toleranceMm": DEFAULT_TOLERANCE_LATERAL_DRIFT_MM,
            },
        )

    # Pre-allocation byte cap check
    total_bytes = nz * ny * nx * ref.bytes_per_voxel
    if total_bytes > max_allocation_bytes:
        raise DicomDecodeError(
            "LIMIT_EXCEEDED",
            f"Decoded CT volume requires {total_bytes} bytes, exceeding cap of {max_allocation_bytes} bytes.",
            details={"requiredBytes": total_bytes, "maxAllocationBytes": max_allocation_bytes},
        )

    voxel_to_world = np.eye(4, dtype=np.float64)
    voxel_to_world[:3, 0] = row_cos * dx
    voxel_to_world[:3, 1] = col_cos * dy
    voxel_to_world[:3, 2] = slice_step
    voxel_to_world[:3, 3] = origin

    det = float(np.linalg.det(voxel_to_world[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "Reconstructed CT affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE", "determinant": det},
        )

    # Reconstructed grid FOV bounds across the 8 grid corners
    recon_corners = np.array(
        [
            (voxel_to_world @ np.array([cx, cy, cz, 1.0], dtype=np.float64))[:3]
            for cx in (0, nx - 1)
            for cy in (0, ny - 1)
            for cz in (0, nz - 1)
        ],
        dtype=np.float64,
    )
    recon_min_lps = recon_corners.min(axis=0)
    recon_max_lps = recon_corners.max(axis=0)
    max_bounds_diff = float(
        max(
            np.max(np.abs(orig_min_lps - recon_min_lps)),
            np.max(np.abs(orig_max_lps - recon_max_lps)),
        )
    )

    # Allocate contiguous little-endian [z, y, x] CT raw sample array
    ct_raw = np.empty((nz, ny, nx), dtype=ref.np_dtype, order="C")
    sop_to_z: dict[str, int] = {}
    sop_to_ipp: dict[str, np.ndarray] = {}
    rescale_per_z: list[tuple[float, float]] = []
    slice_order: list[dict[str, Any]] = []
    slice_files: list[dict[str, Any]] = []

    hu_min = math.inf
    hu_max = -math.inf

    for z, rec in enumerate(records):
        try:
            plane = rec.dataset.pixel_array
        except Exception as exc:
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                f"Failed to decode CT pixel data for slice SOPInstanceUID '{rec.sop_uid}'.",
                details={"reason": "CT_PIXEL_DECODE_FAILED", "sopInstanceUID": rec.sop_uid},
            ) from exc

        if plane.shape != (ny, nx):
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"Decoded CT pixel plane shape {list(plane.shape)} does not match ({ny}, {nx}).",
                details={"reason": "CT_PIXEL_SHAPE_MISMATCH", "sopInstanceUID": rec.sop_uid},
            )

        plane_le = np.ascontiguousarray(plane, dtype=ref.np_dtype)
        ct_raw[z] = plane_le

        # On-demand per-slice HU range without holding float32 full volume
        plane_min_raw = float(np.min(plane_le))
        plane_max_raw = float(np.max(plane_le))
        hu_a = plane_min_raw * rec.rescale_slope + rec.rescale_intercept
        hu_b = plane_max_raw * rec.rescale_slope + rec.rescale_intercept
        hu_min = min(hu_min, hu_a, hu_b)
        hu_max = max(hu_max, hu_a, hu_b)

        sop_to_z[rec.sop_uid] = z
        sop_to_ipp[rec.sop_uid] = rec.ipp
        rescale_per_z.append((rec.rescale_slope, rec.rescale_intercept))
        slice_order.append(
            {
                "zIndex": z,
                "sopInstanceUID": rec.sop_uid,
                "instanceNumber": rec.instance_number,
                "imagePositionPatient": _round_list(rec.ipp.tolist(), 6),
                "rescaleSlope": rec.rescale_slope,
                "rescaleIntercept": rec.rescale_intercept,
                "sourceSha256": rec.source_sha256,
            }
        )
        slice_files.append(
            {
                "zIndex": z,
                "sopInstanceUid": rec.sop_uid,
                "instanceNumber": rec.instance_number,
                "imagePositionPatient": _round_list(rec.ipp.tolist(), 6),
                "rescaleSlope": rec.rescale_slope,
                "rescaleIntercept": rec.rescale_intercept,
                "sourceFileName": rec.source_file_name,
                "sha256": rec.source_sha256,
                "byteLength": rec.source_byte_length,
            }
        )

    # Determine InstanceNumber order relative to physical +normal
    inst_nums = [r.instance_number for r in records]
    if any(n is None for n in inst_nums):
        inst_order = "unknown"
    else:
        inst_ints = [int(n) for n in inst_nums if n is not None]
        if all(inst_ints[i] < inst_ints[i + 1] for i in range(len(inst_ints) - 1)):
            inst_order = "ascending"
        elif all(inst_ints[i] > inst_ints[i + 1] for i in range(len(inst_ints) - 1)):
            inst_order = "descending"
        else:
            inst_order = "mixed"

    slopes = [s for s, _ in rescale_per_z]
    intercepts = [b for _, b in rescale_per_z]
    rescale_uniform = (min(slopes) == max(slopes)) and (min(intercepts) == max(intercepts))

    # Deterministic order-independent source series digest
    sorted_source_pairs = sorted((r.sop_uid, r.source_sha256) for r in records)
    source_series_digest = hashlib.sha256(
        json.dumps(sorted_source_pairs, separators=(",", ":")).encode("utf-8")
    ).hexdigest()

    raw_binary_sha256 = _sha256_bytes(ct_raw.tobytes(order="C"))

    grid: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": {
            "kind": "patient",
            "frameId": f"dicom-for:{ref.frame_of_reference_uid}",
            "dicomFrameOfReferenceUID": ref.frame_of_reference_uid,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in voxel_to_world.reshape(16).tolist()],
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": ref.dtype_name,
    }

    array_descriptor: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "memoryOrder": "zyx",
        "storageOrder": "x-fastest",
        "endianness": "little",
        "shapeZYX": [nz, ny, nx],
        "dtype": ref.dtype_name,
        "byteLength": int(ct_raw.nbytes),
    }

    ct_summary: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        **({"patientId": ref.patient_id} if ref.patient_id else {}),
        "studyInstanceUID": ref.study_uid,
        "seriesInstanceUID": ref.series_uid,
        "frameOfReferenceUID": ref.frame_of_reference_uid,
        "modality": "CT",
        "transferSyntaxUID": ref.transfer_syntax_uid,
        "sliceCount": nz,
        "sliceThicknessTagMm": ref.slice_thickness_mm,
        "physicalSliceSpacingMm": _norm_zero(round(med_diff, 8)),
        "physicalSpacingMaxDeviationMm": _norm_zero(round(max_dev, 8)),
        "maxLateralDriftMm": _norm_zero(round(max_drift, 8)),
        "instanceNumberOrderRelativeToNormal": inst_order,
        "grid": grid,
        "arrayDescriptor": array_descriptor,
        "rawBinarySha256": raw_binary_sha256,
        "relativeBinaryPath": None,
        "relativeManifestPath": None,
        "rescaleUniform": rescale_uniform,
        "rescaleSlopeRange": [float(min(slopes)), float(max(slopes))],
        "rescaleInterceptRange": [float(min(intercepts)), float(max(intercepts))],
        "huRange": {"min": _norm_zero(hu_min), "max": _norm_zero(hu_max)},
        "fovComparison": {
            "originalFovBoundsLPS": {
                "minLPS": _round_list(orig_min_lps.tolist(), 6),
                "maxLPS": _round_list(orig_max_lps.tolist(), 6),
            },
            "reconstructedFovBoundsLPS": {
                "minLPS": _round_list(recon_min_lps.tolist(), 6),
                "maxLPS": _round_list(recon_max_lps.tolist(), 6),
            },
            "maxBoundsDiffMm": _norm_zero(round(max_bounds_diff, 8)),
            "extentMmXYZ": _round_list(
                [(nx - 1) * dx, (ny - 1) * dy, (nz - 1) * med_diff],
                6,
            ),
            "matchesOriginalFov": max_bounds_diff <= DEFAULT_TOLERANCE_FOV_MM,
        },
        "sourceSeriesDigestSha256": source_series_digest,
        "sliceOrder": slice_order,
    }

    return (
        ct_raw,
        ct_summary,
        sop_to_z,
        sop_to_ipp,
        rescale_per_z,
        voxel_to_world,
        ref.iop,
        ref.pixel_spacing_yx,
        slice_files,
    )


def _extract_code_meaning(seq: Any) -> str | None:
    if not seq or len(seq) == 0:
        return None
    meaning = str(getattr(seq[0], "CodeMeaning", "") or "").strip()
    return meaning or None


def _decode_binary_seg(
    seg_file: pathlib.Path,
    *,
    ct_summary: dict[str, Any],
    sop_to_z: dict[str, int],
    sop_to_ipp: dict[str, np.ndarray],
    ct_iop: np.ndarray,
    ct_pixel_spacing_yx: tuple[float, float],
    voxel_volume_mm3: float,
    max_allocation_bytes: int,
) -> tuple[
    dict[str, Any],
    dict[int, np.ndarray],
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    dict[int, str],
]:
    if not seg_file.exists() or not seg_file.is_file():
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "SEG input file does not exist or is not a file.",
            details={"field": "segFile"},
        )

    seg_source_sha256 = _sha256_file(seg_file)
    try:
        seg_ds = pydicom.dcmread(seg_file, force=False)
    except Exception as exc:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "Failed to read DICOM SEG file.",
            details={"field": "segFile", "errorType": type(exc).__name__},
        ) from exc

    seg_ts = str(getattr(getattr(seg_ds, "file_meta", None), "TransferSyntaxUID", "") or "").strip()
    if seg_ts not in SUPPORTED_TRANSFER_SYNTAXES:
        raise DicomDecodeError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported SEG TransferSyntaxUID '{seg_ts or '<missing>'}'.",
            details={
                "reason": "UNSUPPORTED_TRANSFER_SYNTAX",
                "modality": "SEG",
                "transferSyntaxUID": seg_ts or None,
                "supportedTransferSyntaxes": sorted(SUPPORTED_TRANSFER_SYNTAXES.keys()),
            },
            suggestions=["Provide an uncompressed or RLE Lossless DICOM BINARY SEG file."],
        )

    seg_modality = str(getattr(seg_ds, "Modality", "") or "").strip()
    seg_sop_class = str(getattr(seg_ds, "SOPClassUID", "") or "").strip()
    if seg_modality != "SEG" and seg_sop_class != SEG_SOP_CLASS_UID:
        raise DicomDecodeError(
            "UNSUPPORTED_FORMAT",
            f"Input file is not a DICOM Segmentation object (Modality='{seg_modality}', SOPClassUID='{seg_sop_class}').",
            details={
                "reason": "UNSUPPORTED_MODALITY",
                "actualModality": seg_modality or None,
                "sopClassUID": seg_sop_class or None,
            },
        )

    seg_type = str(getattr(seg_ds, "SegmentationType", "") or "").strip()
    if seg_type != "BINARY":
        raise DicomDecodeError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported DICOM SegmentationType '{seg_type or '<missing>'}'; only BINARY is supported in P0.",
            details={
                "reason": "UNSUPPORTED_SEGMENTATION_TYPE",
                "expectedSegmentationType": "BINARY",
                "actualSegmentationType": seg_type or None,
            },
            suggestions=["Convert FRACTIONAL or LABELMAP segmentations explicitly before pairing."],
        )

    bits_allocated = int(getattr(seg_ds, "BitsAllocated", 0))
    bits_stored = int(getattr(seg_ds, "BitsStored", 0))
    high_bit = int(getattr(seg_ds, "HighBit", -1))
    if not (bits_allocated == 1 and bits_stored == 1 and high_bit == 0):
        raise DicomDecodeError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported BINARY SEG bit layout (BitsAllocated={bits_allocated}, BitsStored={bits_stored}, HighBit={high_bit}).",
            details={
                "reason": "UNSUPPORTED_SEG_BIT_LAYOUT",
                "bitsAllocated": bits_allocated,
                "bitsStored": bits_stored,
                "highBit": high_bit,
            },
        )

    seg_series_uid = _require_non_empty_uid(seg_ds, "SeriesInstanceUID", "segFile")
    seg_sop_uid = _require_non_empty_uid(seg_ds, "SOPInstanceUID", "segFile")
    seg_for_uid = _require_non_empty_uid(seg_ds, "FrameOfReferenceUID", "segFile", spatial=True)

    ct_for_uid = str(ct_summary["frameOfReferenceUID"])
    if seg_for_uid != ct_for_uid:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "SEG FrameOfReferenceUID does not match CT FrameOfReferenceUID.",
            details={
                "reason": "FRAME_OF_REFERENCE_MISMATCH",
                "ctFrameOfReferenceUID": ct_for_uid,
                "segFrameOfReferenceUID": seg_for_uid,
            },
        )

    nx, ny, nz = [int(v) for v in ct_summary["grid"]["dimensionsXYZ"]]
    seg_rows = int(getattr(seg_ds, "Rows", 0))
    seg_cols = int(getattr(seg_ds, "Columns", 0))
    if seg_rows != ny or seg_cols != nx:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            f"SEG matrix shape ({seg_rows}x{seg_cols}) does not match CT ({ny}x{nx}).",
            details={
                "reason": "GRID_DIMENSIONS_MISMATCH",
                "ctRowsCols": [ny, nx],
                "segRowsCols": [seg_rows, seg_cols],
            },
        )

    # Validate shared functional groups (IOP / PixelSpacing when present at shared level)
    shared_iop_checked = False
    shared_ps_checked = False
    shared_seq = getattr(seg_ds, "SharedFunctionalGroupsSequence", None)
    if shared_seq and len(shared_seq) > 0:
        shared = shared_seq[0]
        plane_orient_seq = getattr(shared, "PlaneOrientationSequence", None)
        if plane_orient_seq and len(plane_orient_seq) > 0:
            seg_iop = _parse_finite_vector(
                getattr(plane_orient_seq[0], "ImageOrientationPatient", None),
                6,
                "ImageOrientationPatient",
                "SEG SharedFunctionalGroupsSequence",
            )
            if float(np.max(np.abs(seg_iop - ct_iop))) > DEFAULT_TOLERANCE_IOP:
                raise DicomDecodeError(
                    "SPATIAL_MISMATCH",
                    "SEG shared ImageOrientationPatient does not match CT.",
                    details={
                        "reason": "SEG_IOP_MISMATCH",
                        "ctIOP": ct_iop.tolist(),
                        "segIOP": seg_iop.tolist(),
                    },
                )
            shared_iop_checked = True

        pixel_measures_seq = getattr(shared, "PixelMeasuresSequence", None)
        if pixel_measures_seq and len(pixel_measures_seq) > 0:
            seg_ps = _parse_finite_vector(
                getattr(pixel_measures_seq[0], "PixelSpacing", None),
                2,
                "PixelSpacing",
                "SEG SharedFunctionalGroupsSequence",
            )
            if (
                abs(float(seg_ps[0]) - ct_pixel_spacing_yx[0]) > DEFAULT_TOLERANCE_SPACING_MM
                or abs(float(seg_ps[1]) - ct_pixel_spacing_yx[1]) > DEFAULT_TOLERANCE_SPACING_MM
            ):
                raise DicomDecodeError(
                    "SPATIAL_MISMATCH",
                    "SEG shared PixelSpacing does not match CT.",
                    details={
                        "reason": "SEG_PIXEL_SPACING_MISMATCH",
                        "ctPixelSpacing": list(ct_pixel_spacing_yx),
                        "segPixelSpacing": seg_ps.tolist(),
                    },
                )
            shared_ps_checked = True

    # Parse SegmentSequence
    seg_seq = getattr(seg_ds, "SegmentSequence", None)
    if not seg_seq or len(seg_seq) == 0:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "SEG file contains an empty or missing SegmentSequence.",
            details={"reason": "EMPTY_SEGMENT_SEQUENCE"},
        )

    seg_meta_by_num: dict[int, dict[str, Any]] = {}
    for seg_item in seg_seq:
        seg_num = int(getattr(seg_item, "SegmentNumber", 0))
        if seg_num < 1:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"SEG SegmentNumber must be a positive integer (got {seg_num}).",
                details={"segmentNumber": seg_num},
            )
        if seg_num in seg_meta_by_num:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"Duplicate SegmentNumber {seg_num} in SegmentSequence.",
                details={"segmentNumber": seg_num},
            )
        label = str(getattr(seg_item, "SegmentLabel", "") or "").strip() or f"Segment_{seg_num}"
        algo_type = str(getattr(seg_item, "SegmentAlgorithmType", "") or "").strip() or None
        cat_meaning = _extract_code_meaning(getattr(seg_item, "SegmentedPropertyCategoryCodeSequence", None))
        prop_meaning = _extract_code_meaning(getattr(seg_item, "SegmentedPropertyTypeCodeSequence", None))
        seg_meta_by_num[seg_num] = {
            "segmentNumber": seg_num,
            "segmentLabel": label,
            "segmentAlgorithmType": algo_type,
            "categoryCodeMeaning": cat_meaning,
            "propertyTypeCodeMeaning": prop_meaning,
        }

    per_frame_seq = getattr(seg_ds, "PerFrameFunctionalGroupsSequence", None)
    if per_frame_seq is None:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "SEG file is missing PerFrameFunctionalGroupsSequence.",
            details={"reason": "MISSING_PER_FRAME_FUNCTIONAL_GROUPS"},
        )

    frame_count = len(per_frame_seq)
    declared_frames = int(getattr(seg_ds, "NumberOfFrames", frame_count))
    if declared_frames != frame_count:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"SEG NumberOfFrames ({declared_frames}) does not match PerFrameFunctionalGroupsSequence length ({frame_count}).",
            details={"numberOfFrames": declared_frames, "perFrameCount": frame_count},
        )

    # Pre-allocation cap check for independent per-segment uint8 masks
    mask_bytes_per_segment = nz * ny * nx
    total_mask_bytes = mask_bytes_per_segment * len(seg_meta_by_num)
    if total_mask_bytes > max_allocation_bytes:
        raise DicomDecodeError(
            "LIMIT_EXCEEDED",
            f"Decoded segment masks require {total_mask_bytes} bytes, exceeding cap of {max_allocation_bytes} bytes.",
            details={"requiredBytes": total_mask_bytes, "maxAllocationBytes": max_allocation_bytes},
        )

    # Decode SEG pixel array
    if frame_count > 0:
        try:
            seg_arr = seg_ds.pixel_array
        except Exception as exc:
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                "Failed to decode SEG PixelData.",
                details={"reason": "SEG_PIXEL_DECODE_FAILED", "errorType": type(exc).__name__},
            ) from exc

        if seg_arr.ndim == 2:
            seg_arr = seg_arr[np.newaxis, :, :]
        if seg_arr.shape != (frame_count, ny, nx):
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"Decoded SEG pixel_array shape {list(seg_arr.shape)} does not match expected ({frame_count}, {ny}, {nx}).",
                details={"reason": "SEG_PIXEL_SHAPE_MISMATCH", "actualShape": list(seg_arr.shape)},
            )
    else:
        seg_arr = np.zeros((0, ny, nx), dtype=np.uint8)

    sorted_seg_nums = sorted(seg_meta_by_num.keys())
    masks: dict[int, np.ndarray] = {
        sn: np.zeros((nz, ny, nx), dtype=np.uint8, order="C") for sn in sorted_seg_nums
    }
    referenced_frame_counts: dict[int, int] = {sn: 0 for sn in sorted_seg_nums}
    seen_seg_slice: dict[tuple[int, int], int] = {}
    source_frame_mappings: list[dict[str, Any]] = []

    for fi, fg in enumerate(per_frame_seq):
        seg_id_seq = getattr(fg, "SegmentIdentificationSequence", None)
        if not seg_id_seq or len(seg_id_seq) == 0:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"SEG frame {fi} is missing SegmentIdentificationSequence.",
                details={"frameIndex": fi},
            )
        seg_num = int(getattr(seg_id_seq[0], "ReferencedSegmentNumber", -1))
        if seg_num not in masks:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"SEG frame {fi} references undefined SegmentNumber {seg_num}.",
                details={
                    "reason": "UNDEFINED_SEGMENT_NUMBER",
                    "frameIndex": fi,
                    "segmentNumber": seg_num,
                    "definedSegments": sorted_seg_nums,
                },
            )

        # Validate per-frame IOP / PixelSpacing if present (or require shared presence)
        frame_iop_checked = shared_iop_checked
        fg_orient_seq = getattr(fg, "PlaneOrientationSequence", None)
        if fg_orient_seq and len(fg_orient_seq) > 0:
            f_iop = _parse_finite_vector(
                getattr(fg_orient_seq[0], "ImageOrientationPatient", None),
                6,
                "ImageOrientationPatient",
                f"SEG frame {fi}",
            )
            if float(np.max(np.abs(f_iop - ct_iop))) > DEFAULT_TOLERANCE_IOP:
                raise DicomDecodeError(
                    "SPATIAL_MISMATCH",
                    f"SEG frame {fi} ImageOrientationPatient does not match CT.",
                    details={
                        "reason": "SEG_IOP_MISMATCH",
                        "frameIndex": fi,
                        "segmentNumber": seg_num,
                        "ctIOP": ct_iop.tolist(),
                        "segIOP": f_iop.tolist(),
                    },
                )
            frame_iop_checked = True

        frame_ps_checked = shared_ps_checked
        fg_pm_seq = getattr(fg, "PixelMeasuresSequence", None)
        if fg_pm_seq and len(fg_pm_seq) > 0:
            f_ps = _parse_finite_vector(
                getattr(fg_pm_seq[0], "PixelSpacing", None),
                2,
                "PixelSpacing",
                f"SEG frame {fi}",
            )
            if (
                abs(float(f_ps[0]) - ct_pixel_spacing_yx[0]) > DEFAULT_TOLERANCE_SPACING_MM
                or abs(float(f_ps[1]) - ct_pixel_spacing_yx[1]) > DEFAULT_TOLERANCE_SPACING_MM
            ):
                raise DicomDecodeError(
                    "SPATIAL_MISMATCH",
                    f"SEG frame {fi} PixelSpacing does not match CT.",
                    details={
                        "reason": "SEG_PIXEL_SPACING_MISMATCH",
                        "frameIndex": fi,
                        "segmentNumber": seg_num,
                        "ctPixelSpacing": list(ct_pixel_spacing_yx),
                        "segPixelSpacing": f_ps.tolist(),
                    },
                )
            frame_ps_checked = True

        if not frame_iop_checked or not frame_ps_checked:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} lacks ImageOrientationPatient or PixelSpacing in both shared and per-frame functional groups.",
                details={
                    "reason": "MISSING_SEG_SPATIAL_METADATA",
                    "frameIndex": fi,
                    "hasOrientation": frame_iop_checked,
                    "hasPixelSpacing": frame_ps_checked,
                },
            )

        # Resolve referenced CT SOPInstanceUID across all DerivationImageSequence / SourceImageSequence items
        ref_sops: list[str] = []
        seen_ref_sops: set[str] = set()
        deriv_seq = getattr(fg, "DerivationImageSequence", None)
        if deriv_seq:
            for deriv_item in deriv_seq:
                src_seq = getattr(deriv_item, "SourceImageSequence", None)
                if not src_seq:
                    continue
                for src_item in src_seq:
                    uid_val = str(getattr(src_item, "ReferencedSOPInstanceUID", "") or "").strip()
                    if uid_val and uid_val not in seen_ref_sops:
                        seen_ref_sops.add(uid_val)
                        ref_sops.append(uid_val)

        if len(ref_sops) > 1:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} (segment #{seg_num}) ambiguously references {len(ref_sops)} distinct CT SOPInstanceUIDs.",
                details={
                    "reason": "AMBIGUOUS_SOURCE_SOP_REFERENCE",
                    "frameIndex": fi,
                    "segmentNumber": seg_num,
                    "referencedSopInstanceUids": sorted(ref_sops),
                },
            )

        ref_sop = ref_sops[0] if ref_sops else ""
        if not ref_sop or ref_sop not in sop_to_z:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} (segment #{seg_num}) references unknown or missing CT SOPInstanceUID '{ref_sop or '<missing>'}'.",
                details={
                    "reason": "DANGLING_SOURCE_SOP_REFERENCE",
                    "frameIndex": fi,
                    "segmentNumber": seg_num,
                    "referencedSopInstanceUid": ref_sop or None,
                },
            )

        ct_z = sop_to_z[ref_sop]
        key = (seg_num, ct_z)
        if key in seen_seg_slice:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"Duplicate/conflicting SEG frame {fi} for segment #{seg_num} at CT slice z={ct_z} (already mapped by frame {seen_seg_slice[key]}).",
                details={
                    "reason": "DUPLICATE_SEG_FRAME",
                    "frameIndex": fi,
                    "priorFrameIndex": seen_seg_slice[key],
                    "segmentNumber": seg_num,
                    "ctSliceIndex": ct_z,
                    "referencedSopInstanceUid": ref_sop,
                },
            )

        plane_pos_seq = getattr(fg, "PlanePositionSequence", None)
        if not plane_pos_seq or len(plane_pos_seq) == 0:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} is missing PlanePositionSequence.",
                details={"reason": "MISSING_SEG_FRAME_IPP", "frameIndex": fi, "segmentNumber": seg_num},
            )
        frame_ipp = _parse_finite_vector(
            getattr(plane_pos_seq[0], "ImagePositionPatient", None),
            3,
            "ImagePositionPatient",
            f"SEG frame {fi}",
        )
        pos_err = float(np.linalg.norm(frame_ipp - sop_to_ipp[ref_sop]))
        if pos_err > DEFAULT_TOLERANCE_SEG_IPP_MM:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} ImagePositionPatient differs from referenced CT slice by {pos_err:.6f} mm.",
                details={
                    "reason": "SEG_FRAME_POSITION_MISMATCH",
                    "frameIndex": fi,
                    "segmentNumber": seg_num,
                    "ctSliceIndex": ct_z,
                    "referencedSopInstanceUid": ref_sop,
                    "positionErrorMm": pos_err,
                    "toleranceMm": DEFAULT_TOLERANCE_SEG_IPP_MM,
                },
            )

        seen_seg_slice[key] = fi
        referenced_frame_counts[seg_num] += 1

        frame_bin = (seg_arr[fi] > 0).astype(np.uint8, copy=False)
        masks[seg_num][ct_z] = frame_bin
        nonzero_count = int(np.count_nonzero(frame_bin))

        source_frame_mappings.append(
            {
                "frameIndex": fi,
                "segmentNumber": seg_num,
                "referencedSopInstanceUid": ref_sop,
                "ctSliceIndex": ct_z,
                "sourceSegSopInstanceUid": seg_sop_uid,
                "imagePositionPatient": _round_list(frame_ipp.tolist(), 6),
                "positionErrorMm": _norm_zero(round(pos_err, 8)),
                "nonZeroVoxelCount": nonzero_count,
            }
        )

    # Build per-segment summaries & logical digests
    segment_summaries: list[dict[str, Any]] = []
    labels_by_num: dict[int, str] = {}
    for sn in sorted_seg_nums:
        meta = seg_meta_by_num[sn]
        labels_by_num[sn] = str(meta["segmentLabel"])
        mask = masks[sn]
        voxel_count = int(np.count_nonzero(mask))
        vol_mm3 = voxel_count * voxel_volume_mm3
        vol_ml = vol_mm3 / 1000.0
        non_empty_slices = int(np.count_nonzero(np.any(mask, axis=(1, 2))))
        ref_frames = referenced_frame_counts[sn]

        if voxel_count > 0:
            z_idx = np.flatnonzero(np.any(mask, axis=(1, 2)))
            y_idx = np.flatnonzero(np.any(mask, axis=(0, 2)))
            x_idx = np.flatnonzero(np.any(mask, axis=(0, 1)))
            bbox: dict[str, Any] | None = {
                "minXYZ": [int(x_idx[0]), int(y_idx[0]), int(z_idx[0])],
                "maxXYZ": [int(x_idx[-1]) + 1, int(y_idx[-1]) + 1, int(z_idx[-1]) + 1],
            }
        else:
            bbox = None

        logical_sha = compute_canonical_logical_mask_sha256(mask)
        seg_entry: dict[str, Any] = {
            "segmentNumber": sn,
            "segmentLabel": meta["segmentLabel"],
            **({"segmentAlgorithmType": meta["segmentAlgorithmType"]} if meta["segmentAlgorithmType"] else {}),
            **({"categoryCodeMeaning": meta["categoryCodeMeaning"]} if meta["categoryCodeMeaning"] else {}),
            **({"propertyTypeCodeMeaning": meta["propertyTypeCodeMeaning"]} if meta["propertyTypeCodeMeaning"] else {}),
            "voxelCount": voxel_count,
            "volumeMm3": _norm_zero(round(vol_mm3, 6)),
            "volumeMl": _norm_zero(round(vol_ml, 6)),
            "nonEmptySliceCount": non_empty_slices,
            "referencedFrameCount": ref_frames,
            "zeroFilledSliceCount": nz - ref_frames,
            "boundingBoxXYZHalfOpen": bbox,
            "logicalMaskSha256": logical_sha,
            "relativeMaskPath": None,
            "maskByteLength": int(mask.nbytes),
            "maskFileSha256": None,
        }
        segment_summaries.append(seg_entry)

    # Compute pairwise overlaps across all segment pairs (a < b)
    overlaps: list[dict[str, Any]] = []
    counts_by_num = {s["segmentNumber"]: int(s["voxelCount"]) for s in segment_summaries}
    for i, sn_a in enumerate(sorted_seg_nums):
        mask_a = masks[sn_a]
        cnt_a = counts_by_num[sn_a]
        for sn_b in sorted_seg_nums[i + 1 :]:
            mask_b = masks[sn_b]
            cnt_b = counts_by_num[sn_b]
            ov_count = int(np.count_nonzero(np.logical_and(mask_a > 0, mask_b > 0)))
            ov_mm3 = ov_count * voxel_volume_mm3
            ov_ml = ov_mm3 / 1000.0
            if ov_count == 0:
                relation = "disjoint"
            elif ov_count == cnt_a and ov_count == cnt_b:
                relation = "identical"
            elif ov_count == cnt_b:
                relation = "a_contains_b"
            elif ov_count == cnt_a:
                relation = "b_contains_a"
            else:
                relation = "partial_overlap"
            overlaps.append(
                {
                    "segmentNumbers": [sn_a, sn_b],
                    "segmentLabels": [labels_by_num[sn_a], labels_by_num[sn_b]],
                    "overlapVoxelCount": ov_count,
                    "overlapVolumeMm3": _norm_zero(round(ov_mm3, 6)),
                    "overlapVolumeMl": _norm_zero(round(ov_ml, 6)),
                    "relation": relation,
                }
            )

    case_summary: dict[str, Any] = {
        **({"patientId": ct_summary["patientId"]} if "patientId" in ct_summary else {}),
        "studyInstanceUID": ct_summary["studyInstanceUID"],
        "frameOfReferenceUID": ct_summary["frameOfReferenceUID"],
        "segSeriesInstanceUID": seg_series_uid,
        "segSopInstanceUID": seg_sop_uid,
        "segSourceSha256": seg_source_sha256,
        "segTransferSyntaxUID": seg_ts,
        "segSegmentationType": "BINARY",
        "segFrameCount": frame_count,
        "segmentCount": len(sorted_seg_nums),
    }

    return case_summary, masks, segment_summaries, overlaps, source_frame_mappings, labels_by_num


def _build_default_sample_voxels(
    nx: int,
    ny: int,
    nz: int,
    masks: dict[int, np.ndarray],
    labels_by_num: dict[int, str],
) -> list[dict[str, Any]]:
    samples: list[dict[str, Any]] = [
        {"id": "grid_origin_corner", "voxelXYZ": [0, 0, 0]},
        {"id": "grid_center", "voxelXYZ": [nx // 2, ny // 2, nz // 2]},
    ]
    for sn in sorted(masks.keys()):
        mask = masks[sn]
        if not np.any(mask):
            continue
        # Pick deterministic representative voxel closest to centroid inside mask
        z_arr, y_arr, x_arr = np.nonzero(mask)
        cz = float(np.mean(z_arr))
        cy = float(np.mean(y_arr))
        cx = float(np.mean(x_arr))
        dists = (z_arr - cz) ** 2 + (y_arr - cy) ** 2 + (x_arr - cx) ** 2
        best = int(np.argmin(dists))
        slug = re.sub(r"[^a-z0-9]+", "_", labels_by_num[sn].lower()).strip("_") or f"segment_{sn}"
        samples.append(
            {
                "id": f"segment_{sn}_{slug}_interior",
                "voxelXYZ": [int(x_arr[best]), int(y_arr[best]), int(z_arr[best])],
            }
        )
    return samples


def _evaluate_hu_samples(
    sample_voxels: list[dict[str, Any]],
    *,
    ct_raw: np.ndarray,
    rescale_per_z: list[tuple[float, float]],
    voxel_to_world: np.ndarray,
    masks: dict[int, np.ndarray],
    labels_by_num: dict[int, str],
) -> list[dict[str, Any]]:
    if len(sample_voxels) > MAX_SAMPLE_VOXELS:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"sampleVoxels may contain at most {MAX_SAMPLE_VOXELS} entries (received {len(sample_voxels)}).",
            details={"maxSampleVoxels": MAX_SAMPLE_VOXELS, "actualCount": len(sample_voxels)},
        )
    nz, ny, nx = ct_raw.shape
    results: list[dict[str, Any]] = []
    sorted_sns = sorted(masks.keys())

    for spec in sample_voxels:
        if not isinstance(spec, dict) or not isinstance(spec.get("id"), str) or not spec["id"].strip():
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "Each sampleVoxel entry must be an object with a non-empty string id and voxelXYZ.",
            )
        voxel = spec.get("voxelXYZ")
        if (
            not isinstance(voxel, (list, tuple))
            or len(voxel) != 3
            or any(isinstance(v, bool) or not isinstance(v, int) for v in voxel)
        ):
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"sampleVoxel '{spec['id']}' voxelXYZ must be a 3-integer tuple [x, y, z].",
            )
        x, y, z = int(voxel[0]), int(voxel[1]), int(voxel[2])
        if not (0 <= x < nx and 0 <= y < ny and 0 <= z < nz):
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"sampleVoxel '{spec['id']}' {[x, y, z]} is out of bounds for grid {[nx, ny, nz]}.",
                details={"sampleId": spec["id"], "voxelXYZ": [x, y, z], "dimensionsXYZ": [nx, ny, nz]},
            )

        raw_val = float(ct_raw[z, y, x])
        slope, intercept = rescale_per_z[z]
        hu_val = raw_val * slope + intercept
        lps = (voxel_to_world @ np.array([x, y, z, 1.0], dtype=np.float64))[:3]
        member_sns = [sn for sn in sorted_sns if masks[sn][z, y, x] > 0]
        member_labels = [labels_by_num[sn] for sn in member_sns]

        results.append(
            {
                "id": spec["id"].strip(),
                "voxelXYZ": [x, y, z],
                "lpsMm": _round_list(lps.tolist(), 6),
                "rawValue": _norm_zero(raw_val),
                "rescaleSlope": _norm_zero(slope),
                "rescaleIntercept": _norm_zero(intercept),
                "hu": _norm_zero(round(hu_val, 6)),
                "segmentNumbers": member_sns,
                "segmentLabels": member_labels,
            }
        )
    return results


def decode_ct_and_binary_seg(
    ct_dir: str | pathlib.Path,
    seg_file: str | pathlib.Path,
    *,
    out_dir: str | pathlib.Path | None = None,
    allowed_root: str | pathlib.Path | None = None,
    sample_voxels: list[dict[str, Any]] | None = None,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES * 2,
) -> dict[str, Any]:
    """Decode and validate a CT DICOM directory paired with a multi-frame BINARY DICOM SEG."""
    resolved_ct_dir = _resolve_authorized_path(ct_dir, allowed_root=allowed_root, label="ctDir")
    resolved_seg_file = _resolve_authorized_path(seg_file, allowed_root=allowed_root, label="segFile")
    resolved_out_dir = (
        _resolve_authorized_path(out_dir, allowed_root=allowed_root, label="outDir")
        if out_dir is not None
        else None
    )

    (
        ct_raw,
        ct_summary,
        sop_to_z,
        sop_to_ipp,
        rescale_per_z,
        voxel_to_world,
        ct_iop,
        ct_pixel_spacing_yx,
        _slice_files,
    ) = _read_ct_series(resolved_ct_dir, max_allocation_bytes=max_allocation_bytes)

    voxel_volume_mm3 = abs(float(np.linalg.det(voxel_to_world[:3, :3])))

    (
        case_summary,
        masks,
        segment_summaries,
        overlaps,
        source_frame_mappings,
        labels_by_num,
    ) = _decode_binary_seg(
        resolved_seg_file,
        ct_summary=ct_summary,
        sop_to_z=sop_to_z,
        sop_to_ipp=sop_to_ipp,
        ct_iop=ct_iop,
        ct_pixel_spacing_yx=ct_pixel_spacing_yx,
        voxel_volume_mm3=voxel_volume_mm3,
        max_allocation_bytes=max_allocation_bytes,
    )

    nz, ny, nx = ct_raw.shape
    effective_samples = (
        sample_voxels
        if sample_voxels is not None
        else _build_default_sample_voxels(nx, ny, nz, masks, labels_by_num)
    )
    hu_samples = _evaluate_hu_samples(
        effective_samples,
        ct_raw=ct_raw,
        rescale_per_z=rescale_per_z,
        voxel_to_world=voxel_to_world,
        masks=masks,
        labels_by_num=labels_by_num,
    )

    # Segmentation-level canonical logical digest (independent of input frame order or physical encoding)
    seg_digest_input = {
        "version": 1,
        "grid": ct_summary["grid"],
        "segments": [
            {
                "segmentNumber": s["segmentNumber"],
                "segmentLabel": s["segmentLabel"],
                "logicalMaskSha256": s["logicalMaskSha256"],
            }
            for s in segment_summaries
        ],
    }
    segmentation_logical_digest = hashlib.sha256(
        json.dumps(seg_digest_input, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).hexdigest()

    relative_seg_manifest_path: str | None = None

    if resolved_out_dir is not None:
        resolved_out_dir.mkdir(parents=True, exist_ok=True)
        dtype_name = str(ct_summary["grid"]["dtype"])
        ct_rel_bin = f"ct.{dtype_name}.bin"
        ct_rel_manifest = "ct-manifest.json"
        seg_rel_manifest = "seg-manifest.json"

        ct_bin_sha = _atomic_write_bytes(resolved_out_dir / ct_rel_bin, ct_raw.tobytes(order="C"))
        ct_summary["rawBinarySha256"] = ct_bin_sha
        ct_summary["relativeBinaryPath"] = ct_rel_bin
        ct_summary["relativeManifestPath"] = ct_rel_manifest

        _atomic_write_json(resolved_out_dir / ct_rel_manifest, ct_summary)

        for seg_entry in segment_summaries:
            sn = int(seg_entry["segmentNumber"])
            rel_mask = f"masks/segment_{sn}.u8.bin"
            mask_sha = _atomic_write_bytes(
                resolved_out_dir / rel_mask,
                masks[sn].tobytes(order="C"),
            )
            seg_entry["relativeMaskPath"] = rel_mask
            seg_entry["maskFileSha256"] = mask_sha

        relative_seg_manifest_path = seg_rel_manifest

    result: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "caseSummary": case_summary,
        "ct": ct_summary,
        "segments": segment_summaries,
        "overlaps": overlaps,
        "huSamples": hu_samples,
        "sourceFrameMappings": source_frame_mappings,
        "segmentationLogicalDigestSha256": segmentation_logical_digest,
        "relativeSegManifestPath": relative_seg_manifest_path,
    }

    if resolved_out_dir is not None:
        seg_manifest = {
            "schemaVersion": SCHEMA_VERSION,
            "caseSummary": case_summary,
            "grid": ct_summary["grid"],
            "segments": segment_summaries,
            "overlaps": overlaps,
            "sourceFrameMappings": source_frame_mappings,
            "segmentationLogicalDigestSha256": segmentation_logical_digest,
        }
        _atomic_write_json(resolved_out_dir / "seg-manifest.json", seg_manifest)
        _atomic_write_json(resolved_out_dir / "decode-report.json", result)

    return result


def run_dicom_decode_pair_operation(payload: Any) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `dicom.decodePair`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        code = getattr(exc, "code", "INVALID_ARGUMENT")
        message = getattr(exc, "message", "Invalid dicom.decodePair request payload.")
        details = getattr(exc, "details", None)
        suggestions = getattr(exc, "suggestions", None)
        raise DicomDecodeError(code, message, details=details, suggestions=suggestions) from exc

    ct_dir = payload.get("ctDir")
    seg_file = payload.get("segFile")
    out_dir = payload.get("outDir")
    allowed_root = payload.get("allowedRoot")
    sample_voxels = payload.get("sampleVoxels")

    if not isinstance(ct_dir, str) or not ct_dir.strip():
        raise DicomDecodeError("INVALID_ARGUMENT", "ctDir must be a non-empty string.")
    if not isinstance(seg_file, str) or not seg_file.strip():
        raise DicomDecodeError("INVALID_ARGUMENT", "segFile must be a non-empty string.")
    if out_dir is not None and (not isinstance(out_dir, str) or not out_dir.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "outDir must be a non-empty string when provided.")
    if allowed_root is not None and (not isinstance(allowed_root, str) or not allowed_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedRoot must be a non-empty string when provided.")
    if sample_voxels is not None:
        if not isinstance(sample_voxels, list):
            raise DicomDecodeError("INVALID_ARGUMENT", "sampleVoxels must be an array when provided.")
        if len(sample_voxels) > MAX_SAMPLE_VOXELS:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"sampleVoxels may contain at most {MAX_SAMPLE_VOXELS} entries (received {len(sample_voxels)}).",
                details={"maxSampleVoxels": MAX_SAMPLE_VOXELS, "actualCount": len(sample_voxels)},
            )

    return decode_ct_and_binary_seg(
        ct_dir=ct_dir,
        seg_file=seg_file,
        out_dir=out_dir,
        allowed_root=allowed_root,
        sample_voxels=sample_voxels,
    )


def decode_ct_series(
    ct_dir: str | pathlib.Path,
    output_dir: str | pathlib.Path,
    *,
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES * 2,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Decode a standalone single-frame CT DICOM directory into contiguous little-endian raw bytes."""
    input_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_input_root is not None:
        input_extra.append(("allowedInputRoot", allowed_input_root))
    output_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_output_root is not None:
        output_extra.append(("allowedOutputRoot", allowed_output_root))

    resolved_ct_dir = _resolve_authorized_path(
        ct_dir,
        allowed_root=allowed_root,
        label="ctDir",
        extra_roots=input_extra or None,
    )
    resolved_output_dir = _resolve_authorized_path(
        output_dir,
        allowed_root=allowed_root,
        label="outputDir",
        extra_roots=output_extra or None,
    )

    if emit_stderr is not None:
        emit_stderr("[spatial-worker] dicom.decodeCtSeries reading and sorting CT slices")
    if emit_progress is not None:
        emit_progress(10, "decoding", "Reading and validating single-frame CT DICOM series.")

    (
        ct_raw,
        ct_summary,
        _sop_to_z,
        _sop_to_ipp,
        _rescale_per_z,
        _voxel_to_world,
        _ct_iop,
        _ct_pixel_spacing_yx,
        slice_files,
    ) = _read_ct_series(resolved_ct_dir, max_allocation_bytes=max_allocation_bytes)

    if emit_progress is not None:
        emit_progress(
            70,
            "staging",
            f"Writing contiguous little-endian CT volume ({ct_summary['sliceCount']} slices).",
        )

    dtype_name = str(ct_summary["grid"]["dtype"])
    staged_binary_name = f"ct.{dtype_name}.bin"
    raw_bytes = ct_raw.tobytes(order="C")
    ct_bin_sha = _atomic_write_bytes(resolved_output_dir / staged_binary_name, raw_bytes)

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] dicom.decodeCtSeries staged {staged_binary_name} "
            f"slices={ct_summary['sliceCount']} bytes={len(raw_bytes)} sha256={ct_bin_sha[:12]}"
        )
    if emit_progress is not None:
        emit_progress(90, "staged", "Decoded CT binary staged for Core verification.")

    result: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        **({"patientId": ct_summary["patientId"]} if "patientId" in ct_summary else {}),
        "studyInstanceUid": ct_summary["studyInstanceUID"],
        "seriesInstanceUid": ct_summary["seriesInstanceUID"],
        "frameOfReferenceUid": ct_summary["frameOfReferenceUID"],
        "modality": "CT",
        "transferSyntaxUid": ct_summary["transferSyntaxUID"],
        "sliceCount": ct_summary["sliceCount"],
        "sliceThicknessTagMm": ct_summary["sliceThicknessTagMm"],
        "physicalSliceSpacingMm": ct_summary["physicalSliceSpacingMm"],
        "physicalSpacingMaxDeviationMm": ct_summary["physicalSpacingMaxDeviationMm"],
        "maxLateralDriftMm": ct_summary["maxLateralDriftMm"],
        "instanceNumberOrderRelativeToNormal": ct_summary["instanceNumberOrderRelativeToNormal"],
        "regularGrid": ct_summary["grid"],
        "arrayDescriptor": ct_summary["arrayDescriptor"],
        "stagedBinaryFileName": staged_binary_name,
        "ctRawBinarySha256": ct_bin_sha,
        "ctRawBinaryByteLength": int(len(raw_bytes)),
        "sourceSeriesDigestSha256": ct_summary["sourceSeriesDigestSha256"],
        "rescaleUniform": ct_summary["rescaleUniform"],
        "rescaleSlopeRange": ct_summary["rescaleSlopeRange"],
        "rescaleInterceptRange": ct_summary["rescaleInterceptRange"],
        "huRange": ct_summary["huRange"],
        "fovComparison": ct_summary["fovComparison"],
        "slices": slice_files,
    }
    return result


def run_dicom_decode_ct_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `dicom.decodeCtSeries`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        code = getattr(exc, "code", "INVALID_ARGUMENT")
        message = getattr(exc, "message", "Invalid dicom.decodeCtSeries request payload.")
        details = getattr(exc, "details", None)
        suggestions = getattr(exc, "suggestions", None)
        raise DicomDecodeError(code, message, details=details, suggestions=suggestions) from exc

    ct_dir = payload.get("ctDir")
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(ct_dir, str) or not ct_dir.strip():
        raise DicomDecodeError("INVALID_ARGUMENT", "ctDir must be a non-empty string.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise DicomDecodeError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")
    if allowed_root is not None and (not isinstance(allowed_root, str) or not allowed_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedRoot must be a non-empty string when provided.")
    if allowed_input_root is not None and (not isinstance(allowed_input_root, str) or not allowed_input_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedInputRoot must be a non-empty string when provided.")
    if allowed_output_root is not None and (not isinstance(allowed_output_root, str) or not allowed_output_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedOutputRoot must be a non-empty string when provided.")

    return decode_ct_series(
        ct_dir=ct_dir,
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        allowed_output_root=allowed_output_root,
        emit_progress=emit_progress,
        emit_stderr=emit_stderr,
    )
