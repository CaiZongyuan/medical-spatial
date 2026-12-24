"""NIfTI-1 & NIfTI-2 spatial calibration, volume import, and per-object reference mask import.

Implements Medical Spatial MS-14 / IO-01.c (docs/plan.md §5.3–5.4, §16.2):
- Pure-Python raw NIfTI-1 (sizeof_hdr == 348, magic n+1) and NIfTI-2 (sizeof_hdr == 540,
  magic n+2) header inspection for both uncompressed (.nii) and gzip-compressed (.nii.gz).
- Rejects split .hdr/.img (ni1/ni2), truncated/corrupt files, unsupported datatypes,
  unknown spatial units (xyzt_units & 0x07 == 0), missing spatial calibration
  (qform_code == 0 and sform_code == 0), and conflicting qform vs sform headers.
- Explicit RAS+ -> LPS+ conversion: M_lps = diag(-1, -1, 1, 1) @ M_ras, with determinant
  invertibility check and zero silent axis flipping.
- Explicit transform selection provenance (selectedTransform, selectionRule, qformLps,
  sformLps, transformMaxDeltaMm, transformToleranceMm).
- Deterministic local frameId (local-nifti:<sha256-prefix>) without forging a DICOM
  FrameOfReferenceUID.
- Reference label mask import strictly bound to an explicitly selected referenceVolume
  RegularGrid: rejects same-shape-unknown-origin or mismatched/flipped masks with
  SPATIAL_MISMATCH and actionable guidance that resampling requires a new revision.
- Independent per-object binary masks (preserving arbitrary overlaps) and multi-label
  integer masks encoded into production D05 8-slice Zstd level 1 checkpoints.
- Traceable NIfTI test input generator from decoded paired CT + SEG datasets using
  SimpleITK + pure-Python header verification.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import math
import os
import pathlib
import struct
import zlib
from collections.abc import Callable
from typing import Any

import numpy as np

from .dicom_decode import (
    _atomic_write_bytes,
    _atomic_write_json,
    _sha256_bytes,
    sanitize_public_text,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    DEFAULT_MAX_ALLOCATION_BYTES,
    SCHEMA_VERSION,
    GeometryValidationError,
    apply_affine_4x4,
    check_schema_version,
    euclidean_distance_3d,
    invert_affine_4x4,
    validate_regular_grid,
)
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MaskCodecError,
    encode_mask_checkpoint,
    encode_mask_checkpoint_from_crop,
)

# Tolerance justification (documented in docs/evidence/M1/MS-14.md):
# - NIfTI-1 stores pixdim, quatern_b/c/d, qoffset_x/y/z, and srow_x/y/z in float32 (~7 sig digits).
# - For a 512-voxel volume (~400 mm FOV), float32 ULP is ~3.05e-5 mm; quaternion->matrix
#   reconstruction across 512 voxels accumulates at most ~1e-4 mm.
# - 1e-3 mm (1 micrometer) absorbs float32 representation noise while reliably catching any
#   real translation, spacing discrepancy, rotation mismatch, or axis flip.
QFORM_SFORM_CORNER_TOLERANCE_MM = 1e-3
GRID_CORNER_MATCH_TOLERANCE_MM = 1e-3
GRID_MATRIX_ENTRY_TOLERANCE = 1e-4
INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM = 1e-4
AFFINE_SHEAR_ORTHOGONALITY_TOLERANCE = 1e-4
OBLIQUE_ANGLE_THRESHOLD_DEG = 1e-2
NIFTI_MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024  # 512 MiB gzip bomb guard
NIFTI_MAX_VOLUME_ALLOCATION_BYTES = max(DEFAULT_MAX_ALLOCATION_BYTES, 512 * 1024 * 1024)
MAX_SAMPLE_VOXELS = 256

RAS_TO_LPS_4X4 = np.diag([-1.0, -1.0, 1.0, 1.0]).astype(np.float64)

# NIfTI xyzt_units spatial code (bits 0..2) -> (unit_name, scale_to_mm)
NIFTI_SPATIAL_UNITS: dict[int, tuple[str, float]] = {
    1: ("m", 1000.0),
    2: ("mm", 1.0),
    3: ("um", 0.001),
}

# NIfTI xyzt_units temporal code (bits 3..5) -> (unit_name, scale_to_seconds)
NIFTI_TEMPORAL_UNITS: dict[int, tuple[str, float]] = {
    8: ("s", 1.0),
    16: ("ms", 1e-3),
    24: ("us", 1e-6),
}

# Supported NIfTI datatype codes:
# code -> (raw_name, numpy_type_code, bytes_per_voxel, canonical_volume_dtype, is_integer)
NIFTI_SUPPORTED_DATATYPES: dict[int, tuple[str, str, int, str, bool]] = {
    2: ("uint8", "u1", 1, "uint8", True),
    4: ("int16", "i2", 2, "int16", True),
    8: ("int32", "i4", 4, "float32", True),
    16: ("float32", "f4", 4, "float32", False),
    64: ("float64", "f8", 8, "float32", False),
    256: ("int8", "i1", 1, "int16", True),
    512: ("uint16", "u2", 2, "uint16", True),
    768: ("uint32", "u4", 4, "float32", True),
}

NIFTI_KNOWN_UNSUPPORTED_DATATYPES: dict[int, str] = {
    0: "unknown",
    1: "binary_1bit",
    32: "complex64",
    128: "rgb24",
    1024: "int64",
    1280: "uint64",
    1536: "float128",
    1792: "complex128",
    2048: "complex256",
    2304: "rgba32",
}


class NiftiIoError(Exception):
    """Structured NIfTI validation/import error with path-redacted public messages."""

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
            f"NIfTI operation failed with {code}.",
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


def _round_val(value: float, digits: int = 8) -> float:
    return _norm_zero(round(float(value), digits))


def _mat_to_list(mat: np.ndarray) -> list[float]:
    return [_norm_zero(float(v)) for v in mat.reshape(16)]


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _resolve_authorized_path(
    raw_path: str | pathlib.Path,
    *,
    allowed_root: str | pathlib.Path | None,
    label: str,
    extra_roots: list[tuple[str, str | pathlib.Path]] | None = None,
) -> pathlib.Path:
    if isinstance(raw_path, str):
        if not raw_path.strip() or "\x00" in raw_path:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"{label} must be a non-empty filesystem path.",
                details={"field": label},
            )
        candidate = pathlib.Path(raw_path)
    elif isinstance(raw_path, pathlib.Path):
        candidate = raw_path
    else:
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            f"{label} must be a filesystem path string.",
            details={"field": label},
        )

    try:
        resolved = candidate.resolve()
    except OSError as exc:
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            f"Unable to resolve {label} ({type(exc).__name__}).",
            details={"field": label},
        ) from exc

    boundary_roots: list[tuple[str, str | pathlib.Path]] = []
    env_root = os.environ.get("MS_WORKER_ALLOWED_ROOT")
    if env_root and env_root.strip():
        boundary_roots.append(("MS_WORKER_ALLOWED_ROOT", env_root.strip()))
    if allowed_root is not None:
        if isinstance(allowed_root, str) and not allowed_root.strip():
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                "allowedRoot must be a non-empty path when provided.",
                details={"field": "allowedRoot"},
            )
        boundary_roots.append(("allowedRoot", allowed_root))
    if extra_roots:
        for root_label, raw_root in extra_roots:
            if isinstance(raw_root, str) and not raw_root.strip():
                raise NiftiIoError(
                    "INVALID_ARGUMENT",
                    f"{root_label} must be a non-empty path when provided.",
                    details={"field": root_label},
                )
            boundary_roots.append((root_label, raw_root))

    for root_label, raw_root in boundary_roots:
        try:
            resolved_root = pathlib.Path(raw_root).resolve()
        except OSError as exc:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"Unable to resolve {root_label} ({type(exc).__name__}).",
                details={"field": root_label},
            ) from exc
        if not resolved.is_relative_to(resolved_root):
            raise NiftiIoError(
                "PERMISSION_DENIED",
                f"{label} falls outside the authorized {root_label} boundary.",
                details={"field": label, "boundary": root_label},
                suggestions=[
                    f"Provide {label} inside the authorized {root_label} directory."
                ],
            )

    return resolved


def _safe_file_name(path: pathlib.Path) -> str:
    name = path.name.strip()
    if not name or "/" in name or "\\" in name or ".." in name:
        return "input.nii"
    return name


def _read_nifti_file_bytes(
    file_path: pathlib.Path,
    *,
    max_decompressed_bytes: int = NIFTI_MAX_DECOMPRESSED_BYTES,
) -> tuple[bytes, str, int, bytes, bool]:
    """Read raw file bytes, compute SHA-256, and decompress gzip safely if compressed."""
    if not file_path.exists() or not file_path.is_file():
        raise NiftiIoError(
            "RESOURCE_NOT_FOUND",
            "Specified NIfTI file does not exist.",
            details={"fileName": _safe_file_name(file_path), "reason": "FILE_NOT_FOUND"},
        )

    try:
        file_size = file_path.stat().st_size
    except OSError as exc:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"Unable to stat NIfTI file ({type(exc).__name__}).",
            details={"fileName": _safe_file_name(file_path)},
        ) from exc

    if file_size == 0:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            "NIfTI file is empty (0 bytes).",
            details={"fileName": _safe_file_name(file_path), "reason": "EMPTY_FILE"},
        )

    try:
        with file_path.open("rb") as fh:
            magic2 = fh.read(2)
    except OSError as exc:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"Unable to read NIfTI file ({type(exc).__name__}).",
            details={"fileName": _safe_file_name(file_path)},
        ) from exc

    is_gzip = len(magic2) == 2 and magic2[0] == 0x1F and magic2[1] == 0x8B
    if not is_gzip and file_size > max_decompressed_bytes:
        raise NiftiIoError(
            "LIMIT_EXCEEDED",
            f"NIfTI file ({file_size} bytes) exceeds safety limit ({max_decompressed_bytes} bytes).",
            details={
                "fileName": _safe_file_name(file_path),
                "byteLength": file_size,
                "maxDecompressedBytes": max_decompressed_bytes,
                "reason": "FILE_LIMIT_EXCEEDED",
            },
        )

    try:
        raw_file_bytes = file_path.read_bytes()
    except OSError as exc:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"Unable to read NIfTI file ({type(exc).__name__}).",
            details={"fileName": _safe_file_name(file_path)},
        ) from exc

    raw_len = len(raw_file_bytes)
    if raw_len == 0:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            "NIfTI file is empty (0 bytes).",
            details={"fileName": _safe_file_name(file_path), "reason": "EMPTY_FILE"},
        )

    raw_sha = _sha256_bytes(raw_file_bytes)
    is_gzip = raw_len >= 2 and raw_file_bytes[0] == 0x1F and raw_file_bytes[1] == 0x8B

    if is_gzip:
        chunks: list[bytes] = []
        total = 0
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(raw_file_bytes), mode="rb") as gz:
                while True:
                    block = gz.read(1 << 20)
                    if not block:
                        break
                    total += len(block)
                    if total > max_decompressed_bytes:
                        raise NiftiIoError(
                            "LIMIT_EXCEEDED",
                            f"Decompressed NIfTI stream exceeds safety limit ({max_decompressed_bytes} bytes).",
                            details={
                                "fileName": _safe_file_name(file_path),
                                "maxDecompressedBytes": max_decompressed_bytes,
                                "reason": "DECOMPRESSED_LIMIT_EXCEEDED",
                            },
                        )
                    chunks.append(block)
        except NiftiIoError:
            raise
        except (OSError, EOFError, gzip.BadGzipFile, zlib.error) as exc:
            raise NiftiIoError(
                "CORRUPT_ASSET",
                f"Failed to decompress gzip NIfTI stream ({type(exc).__name__}).",
                details={
                    "fileName": _safe_file_name(file_path),
                    "reason": "CORRUPT_GZIP_STREAM",
                },
            ) from exc
        decompressed = b"".join(chunks)
    else:
        if raw_len > max_decompressed_bytes:
            raise NiftiIoError(
                "LIMIT_EXCEEDED",
                f"NIfTI file exceeds safety limit ({max_decompressed_bytes} bytes).",
                details={
                    "fileName": _safe_file_name(file_path),
                    "maxDecompressedBytes": max_decompressed_bytes,
                },
            )
        decompressed = raw_file_bytes

    return raw_file_bytes, raw_sha, raw_len, decompressed, is_gzip


def _build_qform_ras(
    pixdim: tuple[float, ...],
    quatern_b: float,
    quatern_c: float,
    quatern_d: float,
    qoffset_x: float,
    qoffset_y: float,
    qoffset_z: float,
    unit_scale_to_mm: float,
    source_file_name: str,
) -> tuple[np.ndarray, int]:
    values = (
        pixdim[0],
        pixdim[1],
        pixdim[2],
        pixdim[3],
        quatern_b,
        quatern_c,
        quatern_d,
        qoffset_x,
        qoffset_y,
        qoffset_z,
    )
    if not all(math.isfinite(float(v)) for v in values):
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            "NIfTI qform header contains non-finite quaternion, spacing, or offset values.",
            details={"fileName": source_file_name, "reason": "NON_FINITE_QFORM"},
        )

    px, py, pz = float(pixdim[1]), float(pixdim[2]), float(pixdim[3])
    if px <= 0.0 or py <= 0.0 or pz <= 0.0:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"NIfTI qform requires strictly positive pixdim[1..3], got [{px}, {py}, {pz}].",
            details={
                "fileName": source_file_name,
                "pixdim": [px, py, pz],
                "reason": "INVALID_PIXDIM",
            },
        )

    b, c, d = float(quatern_b), float(quatern_c), float(quatern_d)
    norm_sq = b * b + c * c + d * d
    if norm_sq > 1.0 + 1e-6:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"NIfTI qform quaternion has invalid magnitude (b^2+c^2+d^2 = {norm_sq:.6f} > 1).",
            details={"fileName": source_file_name, "reason": "INVALID_QUATERNION"},
        )

    a = math.sqrt(max(0.0, 1.0 - norm_sq))
    rot = np.array(
        [
            [a * a + b * b - c * c - d * d, 2.0 * (b * c - a * d), 2.0 * (b * d + a * c)],
            [2.0 * (b * c + a * d), a * a + c * c - b * b - d * d, 2.0 * (c * d - a * b)],
            [2.0 * (b * d - a * c), 2.0 * (c * d + a * b), a * a + d * d - b * b - c * c],
        ],
        dtype=np.float64,
    )
    qfac = -1 if float(pixdim[0]) < 0.0 else 1

    mat = np.eye(4, dtype=np.float64)
    mat[:3, 0] = rot[:, 0] * px * unit_scale_to_mm
    mat[:3, 1] = rot[:, 1] * py * unit_scale_to_mm
    mat[:3, 2] = rot[:, 2] * (float(qfac) * pz * unit_scale_to_mm)
    mat[:3, 3] = np.array([qoffset_x, qoffset_y, qoffset_z], dtype=np.float64) * unit_scale_to_mm
    return mat, qfac


def _build_sform_ras(
    srow_x: tuple[float, float, float, float],
    srow_y: tuple[float, float, float, float],
    srow_z: tuple[float, float, float, float],
    unit_scale_to_mm: float,
    source_file_name: str,
) -> np.ndarray:
    rows = (*srow_x, *srow_y, *srow_z)
    if not all(math.isfinite(float(v)) for v in rows):
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            "NIfTI sform header contains non-finite affine matrix entries.",
            details={"fileName": source_file_name, "reason": "NON_FINITE_SFORM"},
        )
    mat = np.eye(4, dtype=np.float64)
    mat[0, :] = np.array(srow_x, dtype=np.float64) * unit_scale_to_mm
    mat[1, :] = np.array(srow_y, dtype=np.float64) * unit_scale_to_mm
    mat[2, :] = np.array(srow_z, dtype=np.float64) * unit_scale_to_mm
    return mat


def _validate_invertible_affine(mat_lps: np.ndarray, label: str, source_file_name: str) -> float:
    det = float(np.linalg.det(mat_lps[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"NIfTI {label} 3x3 linear transform is singular (det={det:.3e}); affine must be invertible.",
            details={
                "fileName": source_file_name,
                "transform": label,
                "determinant": det if math.isfinite(det) else None,
                "reason": "SINGULAR_AFFINE",
            },
        )
    return det


def _max_corner_delta_mm(
    mat_a: np.ndarray,
    mat_b: np.ndarray,
    dims_xyz: tuple[int, int, int],
) -> tuple[float, float]:
    nx, ny, nz = dims_xyz
    # Use max(1, n - 1) so single-slice axes (dim == 1) still probe a 1-voxel basis step
    # and cannot mask opposite-sign or mismatched-spacing columns at index 0.
    max_cx = max(1, nx - 1)
    max_cy = max(1, ny - 1)
    max_cz = max(1, nz - 1)
    max_corner = 0.0
    for cx in (0, max_cx):
        for cy in (0, max_cy):
            for cz in (0, max_cz):
                pa = apply_affine_4x4(mat_a, [float(cx), float(cy), float(cz)])
                pb = apply_affine_4x4(mat_b, [float(cx), float(cy), float(cz)])
                max_corner = max(max_corner, euclidean_distance_3d(pa, pb))
    max_entry = float(np.max(np.abs(mat_a[:3, :] - mat_b[:3, :])))
    return max_corner, max_entry


def _compute_fov_bounds_lps(
    mat_lps: np.ndarray,
    dims_xyz: tuple[int, int, int],
) -> dict[str, list[float]]:
    nx, ny, nz = dims_xyz
    corners = [
        apply_affine_4x4(mat_lps, [float(cx), float(cy), float(cz)])
        for cx in (0, nx - 1)
        for cy in (0, ny - 1)
        for cz in (0, nz - 1)
    ]
    xs = [c[0] for c in corners]
    ys = [c[1] for c in corners]
    zs = [c[2] for c in corners]
    return {
        "minLPS": [_round_val(min(xs), 6), _round_val(min(ys), 6), _round_val(min(zs), 6)],
        "maxLPS": [_round_val(max(xs), 6), _round_val(max(ys), 6), _round_val(max(zs), 6)],
    }


def _parse_raw_nifti_header(
    decompressed: bytes,
    source_file_name: str,
) -> dict[str, Any]:
    """Parse raw NIfTI-1 or NIfTI-2 header fields without failing on spatial conflicts yet."""
    if len(decompressed) < 348:
        raise NiftiIoError(
            "UNSUPPORTED_FORMAT",
            f"File is too small ({len(decompressed)} bytes) to be a valid NIfTI-1 (348B) or NIfTI-2 (540B) header.",
            details={
                "fileName": source_file_name,
                "byteLength": len(decompressed),
                "reason": "TRUNCATED_NIFTI_HEADER",
            },
        )

    le_size = struct.unpack_from("<i", decompressed, 0)[0]
    be_size = struct.unpack_from(">i", decompressed, 0)[0]

    if le_size == 348:
        endian = "<"
        format_version = "nifti-1"
    elif be_size == 348:
        endian = ">"
        format_version = "nifti-1"
    elif le_size == 540:
        endian = "<"
        format_version = "nifti-2"
    elif be_size == 540:
        endian = ">"
        format_version = "nifti-2"
    else:
        raise NiftiIoError(
            "UNSUPPORTED_FORMAT",
            f"Unrecognized NIfTI header size (little-endian={le_size}, big-endian={be_size}); expected 348 (NIfTI-1) or 540 (NIfTI-2).",
            details={
                "fileName": source_file_name,
                "sizeofHdrLE": le_size,
                "sizeofHdrBE": be_size,
                "reason": "INVALID_NIFTI_HEADER_SIZE",
            },
        )

    if format_version == "nifti-1":
        magic = decompressed[344:348]
        if magic == b"ni1\x00":
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                "Split NIfTI-1 header/image pairs (.hdr/.img, magic 'ni1') are not supported; use single-file .nii or .nii.gz.",
                details={
                    "fileName": source_file_name,
                    "formatVersion": "nifti-1",
                    "reason": "SPLIT_NIFTI_UNSUPPORTED",
                },
                suggestions=[
                    "Convert the split .hdr/.img pair to a single-file .nii or .nii.gz before importing."
                ],
            )
        if magic != b"n+1\x00":
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                "Invalid NIfTI-1 magic bytes; expected single-file NIfTI-1 ('n+1').",
                details={
                    "fileName": source_file_name,
                    "formatVersion": "nifti-1",
                    "reason": "INVALID_NIFTI_MAGIC",
                },
            )

        dim = struct.unpack_from(f"{endian}8h", decompressed, 40)
        datatype_code, bitpix = struct.unpack_from(f"{endian}2h", decompressed, 70)
        pixdim = struct.unpack_from(f"{endian}8f", decompressed, 76)
        vox_offset_f, scl_slope, scl_inter = struct.unpack_from(f"{endian}3f", decompressed, 108)
        xyzt_units = struct.unpack_from("B", decompressed, 123)[0]
        cal_max, cal_min = struct.unpack_from(f"{endian}2f", decompressed, 124)
        qform_code, sform_code = struct.unpack_from(f"{endian}2h", decompressed, 252)
        quatern_b, quatern_c, quatern_d, qoffset_x, qoffset_y, qoffset_z = struct.unpack_from(
            f"{endian}6f", decompressed, 256
        )
        srow_x = struct.unpack_from(f"{endian}4f", decompressed, 280)
        srow_y = struct.unpack_from(f"{endian}4f", decompressed, 296)
        srow_z = struct.unpack_from(f"{endian}4f", decompressed, 312)
        if (
            not math.isfinite(vox_offset_f)
            or vox_offset_f < 348.0
            or int(vox_offset_f) != vox_offset_f
        ):
            raise NiftiIoError(
                "CORRUPT_ASSET",
                f"Invalid NIfTI-1 vox_offset ({vox_offset_f}); must be a finite integer >= 348.",
                details={
                    "fileName": source_file_name,
                    "voxOffset": vox_offset_f if math.isfinite(vox_offset_f) else None,
                    "minVoxOffset": 348,
                    "reason": "INVALID_VOX_OFFSET",
                },
            )
        vox_offset = int(vox_offset_f)
        min_vox_offset = 348
    else:
        if len(decompressed) < 540:
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                f"File is too small ({len(decompressed)} bytes) for a NIfTI-2 header (540 bytes).",
                details={
                    "fileName": source_file_name,
                    "byteLength": len(decompressed),
                    "reason": "TRUNCATED_NIFTI_HEADER",
                },
            )
        magic = decompressed[4:12]
        if magic == b"ni2\x00\r\n\x1a\n":
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                "Split NIfTI-2 header/image pairs (.hdr/.img, magic 'ni2') are not supported; use single-file .nii or .nii.gz.",
                details={
                    "fileName": source_file_name,
                    "formatVersion": "nifti-2",
                    "reason": "SPLIT_NIFTI_UNSUPPORTED",
                },
                suggestions=[
                    "Convert the split .hdr/.img pair to a single-file .nii or .nii.gz before importing."
                ],
            )
        if magic != b"n+2\x00\r\n\x1a\n":
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                "Invalid NIfTI-2 magic bytes; expected single-file NIfTI-2 ('n+2').",
                details={
                    "fileName": source_file_name,
                    "formatVersion": "nifti-2",
                    "reason": "INVALID_NIFTI_MAGIC",
                },
            )
        datatype_code, bitpix = struct.unpack_from(f"{endian}2h", decompressed, 12)
        dim = struct.unpack_from(f"{endian}8q", decompressed, 16)
        pixdim = struct.unpack_from(f"{endian}8d", decompressed, 104)
        vox_offset = int(struct.unpack_from(f"{endian}q", decompressed, 168)[0])
        scl_slope, scl_inter = struct.unpack_from(f"{endian}2d", decompressed, 176)
        cal_max, cal_min = struct.unpack_from(f"{endian}2d", decompressed, 192)
        qform_code, sform_code = struct.unpack_from(f"{endian}2i", decompressed, 344)
        quatern_b, quatern_c, quatern_d, qoffset_x, qoffset_y, qoffset_z = struct.unpack_from(
            f"{endian}6d", decompressed, 352
        )
        srow_x = struct.unpack_from(f"{endian}4d", decompressed, 400)
        srow_y = struct.unpack_from(f"{endian}4d", decompressed, 432)
        srow_z = struct.unpack_from(f"{endian}4d", decompressed, 464)
        xyzt_units = int(struct.unpack_from(f"{endian}i", decompressed, 500)[0])
        min_vox_offset = 540

    return {
        "formatVersion": format_version,
        "endian": endian,
        "endianness": "little" if endian == "<" else "big",
        "dim": tuple(int(v) for v in dim),
        "datatypeCode": int(datatype_code),
        "bitpix": int(bitpix),
        "pixdim": tuple(float(v) for v in pixdim),
        "voxOffset": int(vox_offset),
        "minVoxOffset": min_vox_offset,
        "headerSclSlope": float(scl_slope),
        "headerSclIntercept": float(scl_inter),
        "headerCalMin": float(cal_min),
        "headerCalMax": float(cal_max),
        "xyztUnits": int(xyzt_units),
        "spatialUnitCode": int(xyzt_units) & 0x07,
        "temporalUnitCode": int(xyzt_units) & 0x38,
        "qformCode": int(qform_code),
        "sformCode": int(sform_code),
        "quatern": (float(quatern_b), float(quatern_c), float(quatern_d)),
        "qoffset": (float(qoffset_x), float(qoffset_y), float(qoffset_z)),
        "srowX": tuple(float(v) for v in srow_x),
        "srowY": tuple(float(v) for v in srow_y),
        "srowZ": tuple(float(v) for v in srow_z),
    }


def parse_and_validate_nifti_header(
    decompressed: bytes,
    *,
    compressed: bool,
    source_file_name: str,
    raw_file_sha256: str,
    raw_file_byte_length: int,
    expected_reference_dims_xyz: tuple[int, int, int] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Validate NIfTI-1/2 header, spatial units, dtype, intensity scaling, and qform/sform rules."""
    raw_hdr = _parse_raw_nifti_header(decompressed, source_file_name)

    ndim = raw_hdr["dim"][0]
    if ndim < 3 or ndim > 7:
        raise NiftiIoError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported NIfTI dimensionality dim[0]={ndim}; only 3D volumes (or higher dimensions of size 1) are supported.",
            details={
                "fileName": source_file_name,
                "ndim": ndim,
                "reason": "UNSUPPORTED_NDIM",
            },
        )
    nx, ny, nz = raw_hdr["dim"][1], raw_hdr["dim"][2], raw_hdr["dim"][3]
    if nx < 1 or ny < 1 or nz < 1:
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            f"NIfTI spatial dimensions must be positive integers, got [{nx}, {ny}, {nz}].",
            details={
                "fileName": source_file_name,
                "dimensionsXYZ": [nx, ny, nz],
                "reason": "INVALID_DIMENSIONS",
            },
        )
    if ndim >= 4 and raw_hdr["dim"][4] > 1:
        temporal_length = int(raw_hdr["dim"][4])
        temporal_unit_code = int(raw_hdr["temporalUnitCode"])
        temporal_unit_info = NIFTI_TEMPORAL_UNITS.get(temporal_unit_code)
        temporal_unit_name = temporal_unit_info[0] if temporal_unit_info is not None else None
        raw_tr = float(raw_hdr["pixdim"][4]) if len(raw_hdr["pixdim"]) > 4 else 0.0
        tr_seconds: float | None = None
        if (
            temporal_unit_info is not None
            and math.isfinite(raw_tr)
            and raw_tr > 0.0
        ):
            tr_seconds = _round_val(raw_tr * temporal_unit_info[1], 6)
        tr_note = f", TR={tr_seconds}s" if tr_seconds is not None else ""
        raise NiftiIoError(
            "UNSUPPORTED_FORMAT",
            (
                f"4D temporal/multi-volume NIfTI series (dim[4]={temporal_length}{tr_note}) "
                "is not yet enabled; Medical Spatial fails closed rather than silently dropping timepoints or DWI volumes."
            ),
            details={
                "fileName": source_file_name,
                "ndim": ndim,
                "dim": list(raw_hdr["dim"][: ndim + 1]),
                "temporalLength": temporal_length,
                "trSeconds": tr_seconds,
                "temporalUnit": temporal_unit_name,
                "reason": "NIFTI_4D_TEMPORAL_NOT_YET_ENABLED",
            },
            suggestions=[
                "Extract a single 3D structural or reference volume (e.g. b0 or mean EPI) before importing into a 3D workspace.",
                "For DWI diffusion gradients, preserve accompanying .bval/.bvec metadata and rotate bvecs via rotate_bvecs_by_registration after affine registration.",
            ],
        )
    for extra_axis in range(4, ndim + 1):
        if raw_hdr["dim"][extra_axis] > 1:
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                f"Unsupported multi-component NIfTI volume (dim[{extra_axis}]={raw_hdr['dim'][extra_axis]} > 1); only 3D scalar volumes are supported.",
                details={
                    "fileName": source_file_name,
                    "dim": list(raw_hdr["dim"][: ndim + 1]),
                    "reason": "UNSUPPORTED_NDIM",
                },
            )
    dims_xyz = (nx, ny, nz)

    # Spatial unit calibration (bits 0..2 of xyzt_units)
    spatial_unit_code = raw_hdr["spatialUnitCode"]
    if spatial_unit_code not in NIFTI_SPATIAL_UNITS:
        same_dims = (
            expected_reference_dims_xyz is not None
            and dims_xyz == expected_reference_dims_xyz
        )
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"NIfTI header is missing valid spatial unit calibration (xyzt_units spatial code={spatial_unit_code}; expected 1=m, 2=mm, or 3=um).",
            details={
                "fileName": source_file_name,
                "xyztUnits": raw_hdr["xyztUnits"],
                "spatialUnitCode": spatial_unit_code,
                "dimensionsXYZ": list(dims_xyz),
                "sameDimensionsAsReference": same_dims,
                "reason": "UNKNOWN_SPATIAL_UNIT",
            },
            suggestions=[
                "Calibrate the NIfTI header spatial unit code (xyzt_units spatial bits: 2=mm, 1=m, 3=um) before importing.",
                "Never assume matching voxel counts imply millimeter calibration.",
            ],
        )
    spatial_unit_name, unit_scale_to_mm = NIFTI_SPATIAL_UNITS[spatial_unit_code]

    # Datatype validation
    dt_code = raw_hdr["datatypeCode"]
    if dt_code not in NIFTI_SUPPORTED_DATATYPES:
        dt_label = NIFTI_KNOWN_UNSUPPORTED_DATATYPES.get(dt_code, f"code_{dt_code}")
        raise NiftiIoError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported NIfTI voxel datatype '{dt_label}' (code={dt_code}).",
            details={
                "fileName": source_file_name,
                "datatypeCode": dt_code,
                "datatypeName": dt_label,
                "supportedDatatypes": [v[0] for v in NIFTI_SUPPORTED_DATATYPES.values()],
                "reason": "UNSUPPORTED_NIFTI_DATATYPE",
            },
            suggestions=[
                "Convert the NIfTI image to a supported scalar datatype (uint8, int8, int16, uint16, int32, uint32, float32, or float64)."
            ],
        )
    raw_dtype_name, np_code, bytes_per_voxel, stored_dtype, is_integer_dtype = (
        NIFTI_SUPPORTED_DATATYPES[dt_code]
    )
    if raw_hdr["bitpix"] != bytes_per_voxel * 8:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"NIfTI header bitpix ({raw_hdr['bitpix']}) disagrees with datatype '{raw_dtype_name}' ({bytes_per_voxel * 8} bits).",
            details={
                "fileName": source_file_name,
                "datatype": raw_dtype_name,
                "bitpix": raw_hdr["bitpix"],
                "expectedBitpix": bytes_per_voxel * 8,
                "reason": "BITPIX_MISMATCH",
            },
        )

    # Voxel data offset & byte-length bounds check
    vox_offset = raw_hdr["voxOffset"]
    if vox_offset < raw_hdr["minVoxOffset"] or vox_offset > len(decompressed):
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"Invalid NIfTI vox_offset ({vox_offset}) for file length {len(decompressed)}.",
            details={
                "fileName": source_file_name,
                "voxOffset": vox_offset,
                "byteLength": len(decompressed),
                "reason": "INVALID_VOX_OFFSET",
            },
        )
    expected_data_bytes = nx * ny * nz * bytes_per_voxel
    available_data_bytes = len(decompressed) - vox_offset
    if available_data_bytes < expected_data_bytes:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"Truncated NIfTI voxel payload: expected {expected_data_bytes} bytes after offset {vox_offset}, got {available_data_bytes} bytes.",
            details={
                "fileName": source_file_name,
                "expectedByteLength": expected_data_bytes,
                "actualByteLength": available_data_bytes,
                "reason": "TRUNCATED_NIFTI_DATA",
            },
        )

    # Intensity scaling (NIfTI spec: scl_slope == 0 or NaN disables scaling -> slope=1, inter=0;
    # ±Inf is always invalid and rejected explicitly).
    raw_slope = raw_hdr["headerSclSlope"]
    raw_inter = raw_hdr["headerSclIntercept"]
    if math.isinf(raw_slope):
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            "NIfTI header has infinite scl_slope.",
            details={"fileName": source_file_name, "reason": "NON_FINITE_SCL_SLOPE"},
        )
    if math.isnan(raw_slope) or raw_slope == 0.0:
        eff_slope = 1.0
        eff_inter = 0.0
        scaling_applied = False
    else:
        if not math.isfinite(raw_inter):
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                "NIfTI header has non-finite scl_inter while scl_slope is non-zero.",
                details={"fileName": source_file_name, "reason": "NON_FINITE_SCL_INTER"},
            )
        eff_slope = _norm_zero(float(raw_slope))
        eff_inter = _norm_zero(float(raw_inter))
        scaling_applied = (eff_slope != 1.0) or (eff_inter != 0.0)

    # qform / sform transform validation & conflict detection
    qform_code = raw_hdr["qformCode"]
    sform_code = raw_hdr["sformCode"]
    if qform_code < 0 or sform_code < 0:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"Invalid negative NIfTI transform code (qform_code={qform_code}, sform_code={sform_code}).",
            details={
                "fileName": source_file_name,
                "qformCode": qform_code,
                "sformCode": sform_code,
                "reason": "INVALID_TRANSFORM_CODE",
            },
        )

    if qform_code == 0 and sform_code == 0:
        same_dims = (
            expected_reference_dims_xyz is not None
            and dims_xyz == expected_reference_dims_xyz
        )
        reason = (
            "MASK_MISSING_SPATIAL_CALIBRATION"
            if expected_reference_dims_xyz is not None
            else "MISSING_SPATIAL_CALIBRATION"
        )
        msg = (
            "NIfTI header has neither qform nor sform calibration (qform_code=0, sform_code=0); "
            + (
                "matching voxel dimensions alone does NOT imply spatial alignment with the reference volume. "
                if same_dims
                else "Medical Spatial never invents an identity affine or origin. "
            )
            + "Provide calibrated qform/sform metadata or perform explicit resampling into a new revision."
        )
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            msg,
            details={
                "fileName": source_file_name,
                "qformCode": qform_code,
                "sformCode": sform_code,
                "dimensionsXYZ": list(dims_xyz),
                "sameDimensionsAsReference": same_dims,
                "reason": reason,
            },
            suggestions=[
                "Populate a valid qform_code > 0 and/or sform_code > 0 with verified spatial origin, spacing, and orientation.",
                "If resampling is required to match a reference grid, execute explicit resampling to create a new revision.",
            ],
        )

    qform_ras: np.ndarray | None = None
    qform_lps: np.ndarray | None = None
    qfac = -1 if raw_hdr["pixdim"][0] < 0.0 else 1
    if qform_code > 0:
        qform_ras, qfac = _build_qform_ras(
            raw_hdr["pixdim"],
            raw_hdr["quatern"][0],
            raw_hdr["quatern"][1],
            raw_hdr["quatern"][2],
            raw_hdr["qoffset"][0],
            raw_hdr["qoffset"][1],
            raw_hdr["qoffset"][2],
            unit_scale_to_mm,
            source_file_name,
        )
        qform_lps = RAS_TO_LPS_4X4 @ qform_ras
        _validate_invertible_affine(qform_lps, "qform", source_file_name)

    sform_ras: np.ndarray | None = None
    sform_lps: np.ndarray | None = None
    if sform_code > 0:
        sform_ras = _build_sform_ras(
            raw_hdr["srowX"],
            raw_hdr["srowY"],
            raw_hdr["srowZ"],
            unit_scale_to_mm,
            source_file_name,
        )
        sform_lps = RAS_TO_LPS_4X4 @ sform_ras
        _validate_invertible_affine(sform_lps, "sform", source_file_name)

    transform_max_delta_mm: float | None = None
    if qform_lps is not None and sform_lps is not None:
        max_corner_delta_mm, max_entry_delta = _max_corner_delta_mm(
            qform_lps, sform_lps, dims_xyz
        )
        transform_max_delta_mm = _norm_zero(max_corner_delta_mm)
        if (
            max_corner_delta_mm > QFORM_SFORM_CORNER_TOLERANCE_MM
            or max_entry_delta > GRID_MATRIX_ENTRY_TOLERANCE
        ):
            raise NiftiIoError(
                "SPATIAL_MISMATCH",
                (
                    f"Conflicting NIfTI qform (code={qform_code}) and sform (code={sform_code}) transforms: "
                    f"max corner/basis discrepancy is {max_corner_delta_mm:.6f} mm, "
                    f"max matrix entry delta is {max_entry_delta:.6f} "
                    f"(tolerances {QFORM_SFORM_CORNER_TOLERANCE_MM} mm / {GRID_MATRIX_ENTRY_TOLERANCE}). "
                    "Medical Spatial refuses to silently overwrite conflicting spatial headers."
                ),
                details={
                    "fileName": source_file_name,
                    "qformCode": qform_code,
                    "sformCode": sform_code,
                    "maxCornerDeltaMm": _round_val(max_corner_delta_mm, 6),
                    "maxMatrixEntryDelta": _round_val(max_entry_delta, 6),
                    "toleranceMm": QFORM_SFORM_CORNER_TOLERANCE_MM,
                    "toleranceMatrixEntry": GRID_MATRIX_ENTRY_TOLERANCE,
                    "qformLps": _mat_to_list(qform_lps),
                    "sformLps": _mat_to_list(sform_lps),
                    "reason": "QFORM_SFORM_CONFLICT",
                },
                suggestions=[
                    "Inspect and reconcile the NIfTI qform and sform matrices in the source header so both describe the same patient-space transform within 1e-3 mm.",
                    "Do not silently copy one matrix over the other without verifying anatomical landmarks.",
                ],
            )
        selected_transform = "sform"
        selection_rule = "sform_preferred_consistent_with_qform"
        selected_lps = sform_lps
        selected_ras = sform_ras
    elif sform_lps is not None and sform_ras is not None:
        selected_transform = "sform"
        selection_rule = "sform_only_qform_absent"
        selected_lps = sform_lps
        selected_ras = sform_ras
    else:
        assert qform_lps is not None and qform_ras is not None
        selected_transform = "qform"
        selection_rule = "qform_only_sform_absent"
        selected_lps = qform_lps
        selected_ras = qform_ras

    linear_det_lps = _validate_invertible_affine(selected_lps, selected_transform, source_file_name)
    handedness_lps = "right-handed" if linear_det_lps > 0.0 else "left-handed"

    # Compute effective physical voxel spacing (mm), oblique angle, and affine shear diagnostics
    col_norms = [
        _norm_zero(float(np.linalg.norm(selected_lps[:3, axis])))
        for axis in range(3)
    ]
    unit_cols = [selected_lps[:3, axis] / col_norms[axis] for axis in range(3)]
    max_shear_cosine = _round_val(
        max(
            abs(float(np.dot(unit_cols[0], unit_cols[1]))),
            abs(float(np.dot(unit_cols[0], unit_cols[2]))),
            abs(float(np.dot(unit_cols[1], unit_cols[2]))),
        ),
        8,
    )
    is_sheared = max_shear_cosine > AFFINE_SHEAR_ORTHOGONALITY_TOLERANCE
    oblique_angles_deg = [
        math.degrees(math.acos(min(1.0, max(0.0, float(np.max(np.abs(u)))))))
        for u in unit_cols
    ]
    oblique_angle_deg = _round_val(max(oblique_angles_deg), 6)
    has_oblique_orientation = oblique_angle_deg > OBLIQUE_ANGLE_THRESHOLD_DEG

    raw_cal_min = raw_hdr["headerCalMin"]
    raw_cal_max = raw_hdr["headerCalMax"]
    # NiiVue convention: ignore bogus default cal_min=0 / cal_max=255 tags on non-uint8 volumes
    bogus_u8_cal = (
        raw_dtype_name != "uint8"
        and math.isfinite(raw_cal_min)
        and math.isfinite(raw_cal_max)
        and abs(raw_cal_min) <= 1e-6
        and abs(raw_cal_max - 255.0) <= 1e-6
    )
    if (
        not bogus_u8_cal
        and math.isfinite(raw_cal_min)
        and math.isfinite(raw_cal_max)
        and raw_cal_max > raw_cal_min
    ):
        cal_min_out: float | None = _norm_zero(raw_cal_min)
        cal_max_out: float | None = _norm_zero(raw_cal_max)
    else:
        cal_min_out = None
        cal_max_out = None

    calibration: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "formatVersion": raw_hdr["formatVersion"],
        "compressed": compressed,
        "endianness": raw_hdr["endianness"],
        "dimensionsXYZ": [nx, ny, nz],
        "pixdimMm": col_norms,
        "qfac": qfac,
        "spatialUnitCode": spatial_unit_code,
        "spatialUnit": spatial_unit_name,
        "unitScaleToMm": unit_scale_to_mm,
        "rawDatatypeCode": dt_code,
        "rawDatatype": raw_dtype_name,
        "storedDtype": stored_dtype,
        "bitpix": raw_hdr["bitpix"],
        "voxOffset": vox_offset,
        "sclSlope": eff_slope,
        "sclIntercept": eff_inter,
        "headerSclSlope": _norm_zero(raw_slope) if math.isfinite(raw_slope) else 0.0,
        "headerSclIntercept": _norm_zero(raw_inter) if math.isfinite(raw_inter) else 0.0,
        "scalingApplied": scaling_applied,
        "calMin": cal_min_out,
        "calMax": cal_max_out,
        "obliqueAngleDeg": oblique_angle_deg,
        "hasObliqueOrientation": has_oblique_orientation,
        "maxShearCosine": max_shear_cosine,
        "isSheared": is_sheared,
        "qformCode": qform_code,
        "sformCode": sform_code,
        "selectedTransform": selected_transform,
        "selectionRule": selection_rule,
        "qformLps": _mat_to_list(qform_lps) if qform_lps is not None else None,
        "sformLps": _mat_to_list(sform_lps) if sform_lps is not None else None,
        "voxelToWorld": _mat_to_list(selected_lps),
        "voxelToWorldRas": _mat_to_list(selected_ras),
        "linearDetLps": _norm_zero(linear_det_lps),
        "handednessLps": handedness_lps,
        "transformMaxDeltaMm": transform_max_delta_mm,
        "transformToleranceMm": QFORM_SFORM_CORNER_TOLERANCE_MM,
        "sourceFileName": source_file_name,
        "rawFileSha256": raw_file_sha256,
        "rawFileByteLength": raw_file_byte_length,
    }

    internal = {
        "endian": raw_hdr["endian"],
        "npCode": np_code,
        "bytesPerVoxel": bytes_per_voxel,
        "storedDtype": stored_dtype,
        "isIntegerDtype": is_integer_dtype,
        "voxOffset": vox_offset,
        "expectedDataBytes": expected_data_bytes,
        "dimsXYZ": dims_xyz,
        "selectedLps": selected_lps,
        "voxelVolumeMm3": abs(linear_det_lps),
    }
    return calibration, internal


def _extract_raw_array_zyx(
    decompressed: bytes,
    internal: dict[str, Any],
    source_file_name: str,
    *,
    max_allocation_bytes: int = NIFTI_MAX_VOLUME_ALLOCATION_BYTES,
) -> np.ndarray:
    """Extract raw 3D array in [z, y, x] order (NIfTI Fortran X-fastest == C [z, y, x])."""
    nx, ny, nz = internal["dimsXYZ"]
    expected_bytes = internal["expectedDataBytes"]
    if expected_bytes > max_allocation_bytes:
        raise NiftiIoError(
            "LIMIT_EXCEEDED",
            f"NIfTI voxel array ({expected_bytes} bytes) exceeds pre-allocation memory limit ({max_allocation_bytes} bytes).",
            details={
                "fileName": source_file_name,
                "requestedBytes": expected_bytes,
                "maxAllocationBytes": max_allocation_bytes,
            },
        )

    vox_offset = internal["voxOffset"]
    np_dtype = np.dtype(f"{internal['endian']}{internal['npCode']}")
    raw_view = memoryview(decompressed)[vox_offset : vox_offset + expected_bytes]
    # NIfTI stores x-fastest (Fortran (nx, ny, nz)), which has identical flat byte layout to C-order (nz, ny, nx).
    arr_zyx = np.frombuffer(raw_view, dtype=np_dtype).reshape((nz, ny, nx))

    if np.issubdtype(arr_zyx.dtype, np.floating):
        if not bool(np.all(np.isfinite(arr_zyx))):
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                "NIfTI floating-point volume contains NaN or Inf voxel values.",
                details={"fileName": source_file_name, "reason": "NON_FINITE_VOXELS"},
            )

    return arr_zyx


def _convert_volume_array_canonical(
    arr_zyx: np.ndarray,
    stored_dtype: str,
    source_file_name: str,
) -> np.ndarray:
    """Convert raw NIfTI array to canonical little-endian C-contiguous [z, y, x] array."""
    if stored_dtype == "uint8":
        return np.ascontiguousarray(arr_zyx, dtype=np.dtype("<u1"))
    if stored_dtype == "int16":
        return np.ascontiguousarray(arr_zyx, dtype=np.dtype("<i2"))
    if stored_dtype == "uint16":
        return np.ascontiguousarray(arr_zyx, dtype=np.dtype("<u2"))
    if stored_dtype == "float32":
        converted = np.ascontiguousarray(arr_zyx.astype(np.float32, copy=False), dtype=np.dtype("<f4"))
        if not bool(np.all(np.isfinite(converted))):
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                "Converting NIfTI voxel values to float32 produced non-finite values (overflow).",
                details={"fileName": source_file_name, "reason": "FLOAT32_OVERFLOW"},
            )
        return converted
    raise NiftiIoError(
        "UNSUPPORTED_FORMAT",
        f"Unsupported canonical stored dtype '{stored_dtype}'.",
        details={"fileName": source_file_name, "storedDtype": stored_dtype},
    )


def _compare_mask_grid_against_reference(
    mask_calibration: dict[str, Any],
    mask_lps: np.ndarray,
    ref_grid: dict[str, Any],
) -> float:
    """Strictly verify mask grid matches referenceVolume RegularGrid; raise SPATIAL_MISMATCH otherwise."""
    ref_dims = tuple(int(v) for v in ref_grid["dimensionsXYZ"])
    mask_dims = tuple(int(v) for v in mask_calibration["dimensionsXYZ"])
    ref_lps = np.asarray(ref_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    same_dims = ref_dims == mask_dims
    file_name = mask_calibration["sourceFileName"]

    if not same_dims:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            (
                f"NIfTI mask '{file_name}' dimensions {list(mask_dims)} do not match "
                f"pinned reference volume dimensions {list(ref_dims)}. "
                "Resampling onto a different grid must be executed explicitly and recorded as a new revision."
            ),
            details={
                "fileName": file_name,
                "referenceDimensionsXYZ": list(ref_dims),
                "maskDimensionsXYZ": list(mask_dims),
                "sameDimensions": False,
                "requiresExplicitResamplingRevision": True,
                "reason": "MASK_GRID_MISMATCH",
            },
            suggestions=[
                "Select a reference volume whose grid matches the NIfTI mask, or run explicit nearest-neighbor resampling to create a new revision."
            ],
        )

    max_corner_delta, max_entry_delta = _max_corner_delta_mm(ref_lps, mask_lps, ref_dims)
    origin_delta_mm = euclidean_distance_3d(
        [float(ref_lps[0, 3]), float(ref_lps[1, 3]), float(ref_lps[2, 3])],
        [float(mask_lps[0, 3]), float(mask_lps[1, 3]), float(mask_lps[2, 3])],
    )

    # Check axis direction / orientation flip explicitly
    ref_dirs = [ref_lps[:3, i] / float(np.linalg.norm(ref_lps[:3, i])) for i in range(3)]
    mask_dirs = [mask_lps[:3, i] / float(np.linalg.norm(mask_lps[:3, i])) for i in range(3)]
    axis_dots = [float(np.dot(ref_dirs[i], mask_dirs[i])) for i in range(3)]
    flipped_axes = [
        axis_name for axis_name, dot in zip(("X", "Y", "Z"), axis_dots) if dot < 0.0
    ]
    orientation_mismatch = any(dot < 0.9999 for dot in axis_dots)

    if (
        max_corner_delta > GRID_CORNER_MATCH_TOLERANCE_MM
        or max_entry_delta > GRID_MATRIX_ENTRY_TOLERANCE
    ):
        flip_note = (
            f" Detected flipped axis orientation on {', '.join(flipped_axes)}."
            if flipped_axes
            else ""
        )
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            (
                f"NIfTI mask '{file_name}' has the same dimensions {list(mask_dims)} as the reference volume, "
                f"but its LPS voxel-to-world transform disagrees (max corner delta {max_corner_delta:.6f} mm, "
                f"origin delta {origin_delta_mm:.6f} mm, tolerance {GRID_CORNER_MATCH_TOLERANCE_MM} mm).{flip_note} "
                "Identical array dimensions do NOT imply spatial alignment; resampling must create a new revision."
            ),
            details={
                "fileName": file_name,
                "referenceDimensionsXYZ": list(ref_dims),
                "maskDimensionsXYZ": list(mask_dims),
                "sameDimensions": True,
                "maxCornerDeltaMm": _round_val(max_corner_delta, 6),
                "maxMatrixEntryDelta": _round_val(max_entry_delta, 6),
                "originDeltaMm": _round_val(origin_delta_mm, 6),
                "toleranceCornerMm": GRID_CORNER_MATCH_TOLERANCE_MM,
                "toleranceMatrixEntry": GRID_MATRIX_ENTRY_TOLERANCE,
                "axisDirectionCosineDots": [_round_val(d, 6) for d in axis_dots],
                "flippedAxes": flipped_axes,
                "orientationMismatch": orientation_mismatch,
                "referenceVoxelToWorld": _mat_to_list(ref_lps),
                "maskVoxelToWorld": _mat_to_list(mask_lps),
                "requiresExplicitResamplingRevision": True,
                "reason": "SAME_SHAPE_SPATIAL_MISMATCH",
            },
            suggestions=[
                "Verify that the NIfTI mask shares the exact origin, spacing, and axis orientation of the selected reference volume.",
                "If the mask is on a different or flipped grid, perform explicit resampling (nearest-neighbor for masks) and commit it as a new revision.",
            ],
        )

    return _norm_zero(max_corner_delta)


def _extract_binary_mask_zyx(
    arr_zyx: np.ndarray,
    calibration: dict[str, Any],
    *,
    label_value: int | None,
    source_file_name: str,
) -> np.ndarray:
    """Validate mask values and extract a strict uint8 {0, 1} [z, y, x] binary mask."""
    scaling_applied = bool(calibration["scalingApplied"])
    slope = float(calibration["sclSlope"])
    inter = float(calibration["sclIntercept"])

    int64_cast_limit = 9_000_000_000_000_000_000.0  # strictly within int64 [-9.22e18, 9.22e18]

    if scaling_applied:
        with np.errstate(over="ignore", invalid="ignore"):
            scaled = arr_zyx.astype(np.float64) * slope + inter
        if not bool(np.all(np.isfinite(scaled))):
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"Applying NIfTI intensity scaling to mask '{source_file_name}' overflowed finite floating-point range.",
                details={
                    "fileName": source_file_name,
                    "reason": "MASK_SCALING_OVERFLOW",
                },
            )
        rounded = np.rint(scaled)
        if float(np.max(np.abs(scaled - rounded))) > 1e-5:
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                f"NIfTI mask '{source_file_name}' contains non-integer scaled values; fractional/probability masks are not supported as binary reference labels.",
                details={
                    "fileName": source_file_name,
                    "reason": "NON_INTEGER_MASK_VALUES",
                },
            )
        if float(rounded.min()) < -int64_cast_limit or float(rounded.max()) > int64_cast_limit:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"NIfTI mask '{source_file_name}' scaled values exceed valid integer label range.",
                details={
                    "fileName": source_file_name,
                    "reason": "MASK_VALUE_OUT_OF_INT64_RANGE",
                },
            )
        int_arr = rounded.astype(np.int64)
    elif np.issubdtype(arr_zyx.dtype, np.floating):
        rounded = np.rint(arr_zyx)
        if float(np.max(np.abs(arr_zyx - rounded))) > 1e-5:
            raise NiftiIoError(
                "UNSUPPORTED_FORMAT",
                f"NIfTI mask '{source_file_name}' contains fractional float values; expected integer binary or label values.",
                details={
                    "fileName": source_file_name,
                    "reason": "NON_INTEGER_MASK_VALUES",
                },
            )
        if float(rounded.min()) < -int64_cast_limit or float(rounded.max()) > int64_cast_limit:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"NIfTI mask '{source_file_name}' float values exceed valid integer label range.",
                details={
                    "fileName": source_file_name,
                    "reason": "MASK_VALUE_OUT_OF_INT64_RANGE",
                },
            )
        int_arr = rounded.astype(np.int64)
    else:
        int_arr = arr_zyx

    if label_value is not None:
        if not _is_strict_int(label_value) or label_value < 1:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                "Segment labelValue must be a positive integer when specified.",
                details={"fileName": source_file_name, "labelValue": label_value},
            )
        return np.ascontiguousarray((int_arr == label_value).astype(np.uint8))

    min_val = int(int_arr.min())
    max_val = int(int_arr.max())
    if min_val < 0 or max_val > 1:
        unique_preview = [int(v) for v in np.unique(int_arr)[:16]]
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            (
                f"Per-object binary NIfTI mask '{source_file_name}' contains values outside {{0, 1}} "
                f"(found range [{min_val}, {max_val}]). Specify labelValue explicitly to extract a label from a multi-label mask."
            ),
            details={
                "fileName": source_file_name,
                "minValue": min_val,
                "maxValue": max_val,
                "sampleUniqueValues": unique_preview,
                "reason": "NON_BINARY_MASK_WITHOUT_LABEL_VALUE",
            },
            suggestions=[
                "Provide binary {0, 1} per-object NIfTI masks, or set segment.labelValue to the integer label value to extract."
            ],
        )

    return np.ascontiguousarray(int_arr.astype(np.uint8, copy=False))


def _compute_segment_landmarks(
    mask_zyx: np.ndarray,
    ref_lps: np.ndarray,
    *,
    segment_id: str,
    segment_number: int,
    label: str,
    origin_zyx: tuple[int, int, int] = (0, 0, 0),
) -> list[dict[str, Any]]:
    """Compute deterministic landmark checks (first, centroid-nearest, last foreground voxel)."""
    coords_zyx = np.argwhere(mask_zyx != 0)
    if coords_zyx.shape[0] == 0:
        return []
    oz, oy, ox = origin_zyx
    if oz != 0 or oy != 0 or ox != 0:
        coords_zyx = coords_zyx + np.array([oz, oy, ox], dtype=coords_zyx.dtype)

    first_zyx = coords_zyx[0]
    last_zyx = coords_zyx[-1]
    centroid_zyx = coords_zyx.mean(axis=0)
    dists_sq = np.sum((coords_zyx - centroid_zyx) ** 2, axis=1)
    mid_zyx = coords_zyx[int(np.argmin(dists_sq))]

    candidates = [
        (f"{segment_id}:first", first_zyx),
        (f"{segment_id}:centroid", mid_zyx),
        (f"{segment_id}:last", last_zyx),
    ]
    out: list[dict[str, Any]] = []
    seen: set[tuple[int, int, int]] = set()
    for lm_id, pt_zyx in candidates:
        xyz = (int(pt_zyx[2]), int(pt_zyx[1]), int(pt_zyx[0]))
        if xyz in seen:
            continue
        seen.add(xyz)
        world = apply_affine_4x4(ref_lps, [float(xyz[0]), float(xyz[1]), float(xyz[2])])
        out.append(
            {
                "id": lm_id,
                "segmentId": segment_id,
                "segmentNumber": segment_number,
                "label": label,
                "voxelXYZ": [xyz[0], xyz[1], xyz[2]],
                "worldLPS": [_round_val(v, 6) for v in world],
                "insideMask": True,
            }
        )
    return out


def _index_multilabel_bboxes(
    raw_arr: np.ndarray,
    calibration: dict[str, Any],
) -> dict[int, tuple[int, int, int, int, int, int]] | None:
    """Single-pass per-label bounding box index for integer multi-label volumes (scale=1, inter=0)."""
    if bool(calibration.get("scalingApplied")):
        slope = float(calibration["sclSlope"])
        inter = float(calibration["sclIntercept"])
        if abs(slope - 1.0) > 1e-9 or abs(inter) > 1e-9:
            return None
    if not np.issubdtype(raw_arr.dtype, np.integer):
        return None

    nz, ny, nx = raw_arr.shape
    bboxes: dict[int, list[int]] = {}
    for z in range(nz):
        sl = raw_arr[z]
        nz_mask = sl != 0
        if not np.any(nz_mask):
            continue
        labels_on_slice = np.unique(sl[nz_mask])
        for lv_np in labels_on_slice:
            lv = int(lv_np)
            hit = sl == lv
            ys = np.flatnonzero(hit.any(axis=1))
            xs = np.flatnonzero(hit.any(axis=0))
            y0, y1 = int(ys[0]), int(ys[-1]) + 1
            x0, x1 = int(xs[0]), int(xs[-1]) + 1
            cur = bboxes.get(lv)
            if cur is None:
                bboxes[lv] = [x0, x1, y0, y1, z, z + 1]
            else:
                if x0 < cur[0]:
                    cur[0] = x0
                if x1 > cur[1]:
                    cur[1] = x1
                if y0 < cur[2]:
                    cur[2] = y0
                if y1 > cur[3]:
                    cur[3] = y1
                cur[5] = z + 1

    return {lv: (b[0], b[1], b[2], b[3], b[4], b[5]) for lv, b in bboxes.items()}


def _compute_pairwise_overlaps(
    segment_entries: list[
        tuple[int, str, tuple[int, int, int, int, int, int] | None, np.ndarray | None, int]
    ],
    voxel_volume_mm3: float,
) -> list[dict[str, Any]]:
    overlaps: list[dict[str, Any]] = []
    for i in range(len(segment_entries)):
        num_a, label_a, bbox_a, crop_a, count_a = segment_entries[i]
        for j in range(i + 1, len(segment_entries)):
            num_b, label_b, bbox_b, crop_b, count_b = segment_entries[j]
            overlap_count = 0
            if bbox_a is not None and bbox_b is not None and crop_a is not None and crop_b is not None:
                ix0 = max(bbox_a[0], bbox_b[0])
                ix1 = min(bbox_a[1], bbox_b[1])
                iy0 = max(bbox_a[2], bbox_b[2])
                iy1 = min(bbox_a[3], bbox_b[3])
                iz0 = max(bbox_a[4], bbox_b[4])
                iz1 = min(bbox_a[5], bbox_b[5])
                if ix0 < ix1 and iy0 < iy1 and iz0 < iz1:
                    sub_a = crop_a[
                        iz0 - bbox_a[4] : iz1 - bbox_a[4],
                        iy0 - bbox_a[2] : iy1 - bbox_a[2],
                        ix0 - bbox_a[0] : ix1 - bbox_a[0],
                    ]
                    sub_b = crop_b[
                        iz0 - bbox_b[4] : iz1 - bbox_b[4],
                        iy0 - bbox_b[2] : iy1 - bbox_b[2],
                        ix0 - bbox_b[0] : ix1 - bbox_b[0],
                    ]
                    overlap_count = int(np.count_nonzero((sub_a != 0) & (sub_b != 0)))
            overlap_mm3 = overlap_count * voxel_volume_mm3
            if overlap_count == 0:
                relation = "disjoint"
            elif overlap_count == count_a and overlap_count == count_b:
                relation = "identical"
            elif overlap_count == count_b:
                relation = "a_contains_b"
            elif overlap_count == count_a:
                relation = "b_contains_a"
            else:
                relation = "partial_overlap"
            overlaps.append(
                {
                    "segmentNumbers": [num_a, num_b],
                    "segmentLabels": [label_a, label_b],
                    "overlapVoxelCount": overlap_count,
                    "overlapVolumeMm3": _round_val(overlap_mm3, 6),
                    "overlapVolumeMl": _round_val(overlap_mm3 / 1000.0, 6),
                    "relation": relation,
                }
            )
    return overlaps


def inspect_nifti_header(
    nifti_path: str | pathlib.Path,
    *,
    reference_grid: dict[str, Any] | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
) -> dict[str, Any]:
    """Inspect a NIfTI-1/2 header and return either full calibration or actionable conflict diagnostics."""
    resolved = _resolve_authorized_path(
        nifti_path, allowed_root=allowed_input_root, label="niftiPath"
    )
    source_file_name = _safe_file_name(resolved)
    _, raw_sha, raw_len, decompressed, compressed = _read_nifti_file_bytes(resolved)

    ref_valid: dict[str, Any] | None = None
    ref_dims: tuple[int, int, int] | None = None
    if reference_grid is not None:
        try:
            ref_valid = validate_regular_grid(reference_grid)
            ref_dims = tuple(int(v) for v in ref_valid["dimensionsXYZ"])
        except GeometryValidationError as exc:
            raise NiftiIoError(
                exc.code,
                exc.message,
                details=exc.details,
                suggestions=exc.suggestions,
            ) from exc

    try:
        calibration, internal = parse_and_validate_nifti_header(
            decompressed,
            compressed=compressed,
            source_file_name=source_file_name,
            raw_file_sha256=raw_sha,
            raw_file_byte_length=raw_len,
            expected_reference_dims_xyz=ref_dims,
        )
        grid_alignment_delta_mm: float | None = None
        if ref_valid is not None:
            grid_alignment_delta_mm = _compare_mask_grid_against_reference(
                calibration, internal["selectedLps"], ref_valid
            )
        return {
            "schemaVersion": SCHEMA_VERSION,
            "valid": True,
            "sourceFileName": source_file_name,
            "rawFileSha256": raw_sha,
            "rawFileByteLength": raw_len,
            "compressed": compressed,
            "calibration": calibration,
            "gridAlignmentMaxCornerDeltaMm": grid_alignment_delta_mm,
            "diagnostic": None,
        }
    except NiftiIoError as exc:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "valid": False,
            "sourceFileName": source_file_name,
            "rawFileSha256": raw_sha,
            "rawFileByteLength": raw_len,
            "compressed": compressed,
            "calibration": None,
            "gridAlignmentMaxCornerDeltaMm": None,
            "diagnostic": exc.to_error_dict(),
        }


def decode_nifti_volume(
    nifti_path: str | pathlib.Path,
    output_dir: str | pathlib.Path,
    *,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Decode and validate a NIfTI-1/2 volume and stage canonical little-endian [z, y, x] array."""
    def _progress(pct: int, phase: str, msg: str) -> None:
        if emit_progress is not None:
            emit_progress(pct, phase, msg)

    def _log(line: str) -> None:
        if emit_stderr is not None:
            emit_stderr(line)

    resolved_in = _resolve_authorized_path(
        nifti_path, allowed_root=allowed_input_root, label="niftiPath"
    )
    resolved_out = _resolve_authorized_path(
        output_dir, allowed_root=allowed_output_root, label="outputDir"
    )
    source_file_name = _safe_file_name(resolved_in)

    _log(f"[spatial-worker] nifti.decodeVolume start file={source_file_name}")
    _progress(10, "reading", f"Reading NIfTI file {source_file_name}.")

    _, raw_sha, raw_len, decompressed, compressed = _read_nifti_file_bytes(resolved_in)

    _progress(30, "calibrating", "Validating NIfTI header, spatial units, and qform/sform.")
    calibration, internal = parse_and_validate_nifti_header(
        decompressed,
        compressed=compressed,
        source_file_name=source_file_name,
        raw_file_sha256=raw_sha,
        raw_file_byte_length=raw_len,
    )

    if calibration.get("isSheared"):
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            (
                f"NIfTI volume '{source_file_name}' has affine shear (max axis cosine={calibration['maxShearCosine']:.6f} "
                f"> orthogonality tolerance {AFFINE_SHEAR_ORTHOGONALITY_TOLERANCE:.1e}). "
                "Medical Spatial refuses to silently resample sheared volumes onto an orthogonal grid."
            ),
            details={
                "fileName": source_file_name,
                "maxShearCosine": calibration["maxShearCosine"],
                "tolerance": AFFINE_SHEAR_ORTHOGONALITY_TOLERANCE,
                "obliqueAngleDeg": calibration["obliqueAngleDeg"],
                "hasObliqueOrientation": calibration["hasObliqueOrientation"],
                "isSheared": True,
                "reason": "AFFINE_SHEAR_EXCEEDS_TOLERANCE",
            },
            suggestions=[
                "Explicitly resample the sheared volume onto an orthogonal RegularGrid prior to import so resampling provenance is recorded."
            ],
        )

    _progress(55, "decoding", "Decoding NIfTI voxel array to canonical little-endian [z, y, x].")
    raw_arr = _extract_raw_array_zyx(decompressed, internal, source_file_name)
    stored_dtype = calibration["storedDtype"]
    canonical_arr = _convert_volume_array_canonical(raw_arr, stored_dtype, source_file_name)

    raw_min = _norm_zero(float(canonical_arr.min()))
    raw_max = _norm_zero(float(canonical_arr.max()))
    eff_slope = float(calibration["sclSlope"])
    eff_inter = float(calibration["sclIntercept"])
    v0 = raw_min * eff_slope + eff_inter
    v1 = raw_max * eff_slope + eff_inter
    if not (math.isfinite(v0) and math.isfinite(v1)):
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            "Applying NIfTI scl_slope/scl_inter intensity scaling overflowed finite floating-point range.",
            details={
                "fileName": source_file_name,
                "sclSlope": eff_slope,
                "sclIntercept": eff_inter,
                "reason": "INTENSITY_SCALING_OVERFLOW",
            },
        )
    scaled_min = _norm_zero(min(v0, v1))
    scaled_max = _norm_zero(max(v0, v1))
    intensity_cal = compute_nifti_intensity_calibration(
        canonical_arr,
        scl_slope=eff_slope,
        scl_inter=eff_inter,
        cal_min=calibration.get("calMin"),
        cal_max=calibration.get("calMax"),
        scaled_min=scaled_min,
        scaled_max=scaled_max,
        dtype_name=str(calibration.get("rawDatatype") or stored_dtype),
    )

    # Verify index <-> world roundtrip within 1e-4 mm
    mat_lps = internal["selectedLps"]
    inv_lps = invert_affine_4x4(mat_lps)
    nx, ny, nz = internal["dimsXYZ"]
    max_rt_err = 0.0
    for cx in (0, nx - 1):
        for cy in (0, ny - 1):
            for cz in (0, nz - 1):
                w = apply_affine_4x4(mat_lps, [float(cx), float(cy), float(cz)])
                rt_idx = apply_affine_4x4(inv_lps, w)
                w_rt = apply_affine_4x4(mat_lps, rt_idx)
                max_rt_err = max(max_rt_err, euclidean_distance_3d(w, w_rt))
    if max_rt_err > INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"NIfTI affine index<->world roundtrip error ({max_rt_err:.3e} mm) exceeds tolerance {INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM} mm.",
            details={
                "fileName": source_file_name,
                "maxRoundtripErrorMm": max_rt_err,
                "toleranceMm": INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM,
                "reason": "AFFINE_CONDITIONING_ERROR",
            },
        )

    local_frame_id = f"local-nifti:{raw_sha[:16]}"
    regular_grid = {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": {
            "kind": "patient",
            "frameId": local_frame_id,
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": calibration["voxelToWorld"],
        "voxelConvention": "zero-based-voxel-center",
        "storageOrder": "x-fastest",
        "dtype": stored_dtype,
    }
    validate_regular_grid(regular_grid)

    array_bytes = canonical_arr.tobytes(order="C")
    staged_binary_name = f"nifti-volume-{raw_sha[:12]}.{stored_dtype}.bin"
    resolved_out.mkdir(parents=True, exist_ok=True)
    _progress(80, "staging", "Staging canonical volume binary payload.")
    try:
        array_sha = _atomic_write_bytes(resolved_out / staged_binary_name, array_bytes)
    except Exception as exc:
        if hasattr(exc, "code"):
            raise NiftiIoError(
                getattr(exc, "code"),
                getattr(exc, "message", str(exc)),
                details=getattr(exc, "details", None),
                retryable=getattr(exc, "retryable", False),
                suggestions=getattr(exc, "suggestions", None),
            ) from exc
        raise

    array_descriptor = {
        "schemaVersion": SCHEMA_VERSION,
        "memoryOrder": "zyx",
        "storageOrder": "x-fastest",
        "endianness": "little",
        "shapeZYX": [nz, ny, nx],
        "dtype": stored_dtype,
        "byteLength": len(array_bytes),
    }

    fov_bounds = _compute_fov_bounds_lps(mat_lps, (nx, ny, nz))

    _progress(100, "staged", "NIfTI volume decoded and staged.")
    _log(
        f"[spatial-worker] nifti.decodeVolume done file={source_file_name} "
        f"dims={nx}x{ny}x{nz} dtype={stored_dtype} arraySha={array_sha[:12]}"
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "localFrameId": local_frame_id,
        "regularGrid": regular_grid,
        "arrayDescriptor": array_descriptor,
        "calibration": calibration,
        "stagedBinaryFileName": staged_binary_name,
        "rawBinarySha256": array_sha,
        "rawBinaryByteLength": len(array_bytes),
        "rawValueRange": {"min": raw_min, "max": raw_max},
        "scaledValueRange": {"min": scaled_min, "max": scaled_max},
        "displayWindow": intensity_cal,
        "intensityCalibration": intensity_cal,
        "fovBoundsLPS": fov_bounds,
        "maxRoundtripErrorMm": _norm_zero(max_rt_err),
    }


def decode_nifti_mask_set(
    *,
    reference_grid: dict[str, Any],
    segments: list[dict[str, Any]],
    output_dir: str | pathlib.Path,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    sample_voxels: list[dict[str, Any]] | None = None,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Validate and decode one or more per-object NIfTI masks bound to reference_grid into D05 checkpoints."""
    def _progress(pct: int, phase: str, msg: str) -> None:
        if emit_progress is not None:
            emit_progress(pct, phase, msg)

    def _log(line: str) -> None:
        if emit_stderr is not None:
            emit_stderr(line)

    try:
        ref_valid = validate_regular_grid(reference_grid)
    except GeometryValidationError as exc:
        raise NiftiIoError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc

    if not isinstance(segments, list) or len(segments) == 0:
        raise NiftiIoError(
            "INVALID_ARGUMENT",
            "segments must be a non-empty list of NIfTI mask descriptors.",
            details={"field": "segments"},
        )

    resolved_out = _resolve_authorized_path(
        output_dir, allowed_root=allowed_output_root, label="outputDir"
    )
    resolved_out.mkdir(parents=True, exist_ok=True)

    ref_dims = tuple(int(v) for v in ref_valid["dimensionsXYZ"])
    ref_lps = np.asarray(ref_valid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    voxel_vol_mm3 = abs(float(np.linalg.det(ref_lps[:3, :3])))

    _log(f"[spatial-worker] nifti.decodeMaskSet start segments={len(segments)}")
    _progress(5, "initializing", f"Validating {len(segments)} NIfTI reference label mask(s).")

    # Cache parsed files + single-pass per-label bbox index for multi-label NIfTI files
    file_cache: dict[
        pathlib.Path,
        tuple[dict[str, Any], dict[str, Any], np.ndarray, float, dict[int, tuple[int, int, int, int, int, int]] | None],
    ] = {}
    decoded_segments_out: list[dict[str, Any]] = []
    overlap_inputs: list[
        tuple[int, str, tuple[int, int, int, int, int, int] | None, np.ndarray | None, int]
    ] = []
    seen_segment_ids: set[str] = set()
    seen_segment_numbers: set[int] = set()

    for idx, seg_spec in enumerate(segments):
        if not isinstance(seg_spec, dict):
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"segments[{idx}] must be an object.",
                details={"index": idx},
            )
        segment_id = seg_spec.get("segmentId")
        if not isinstance(segment_id, str) or not segment_id.strip():
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"segments[{idx}].segmentId must be a non-empty string.",
                details={"index": idx},
            )
        segment_id = segment_id.strip()
        if segment_id in seen_segment_ids:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"Duplicate segmentId '{segment_id}' in NIfTI mask import.",
                details={"segmentId": segment_id},
            )
        seen_segment_ids.add(segment_id)

        seg_num = seg_spec.get("segmentNumber", idx + 1)
        if not _is_strict_int(seg_num) or seg_num < 1:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"segments[{idx}].segmentNumber must be a positive integer.",
                details={"index": idx},
            )
        if seg_num in seen_segment_numbers:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"Duplicate segmentNumber {seg_num} in NIfTI mask import.",
                details={"segmentNumber": seg_num},
            )
        seen_segment_numbers.add(seg_num)

        label = seg_spec.get("label")
        if not isinstance(label, str) or not label.strip():
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"segments[{idx}].label must be a non-empty string.",
                details={"index": idx},
            )
        safe_label = sanitize_public_text(label, f"Segment_{seg_num}")

        raw_file_path = seg_spec.get("filePath")
        if not isinstance(raw_file_path, str) or not raw_file_path.strip():
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"segments[{idx}].filePath must be a non-empty path.",
                details={"index": idx},
            )
        resolved_seg_path = _resolve_authorized_path(
            raw_file_path,
            allowed_root=allowed_input_root,
            label=f"segments[{idx}].filePath",
        )
        source_file_name = _safe_file_name(resolved_seg_path)
        label_value = seg_spec.get("labelValue")
        if label_value is not None and (not _is_strict_int(label_value) or label_value < 1):
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"segments[{idx}].labelValue must be a positive integer when provided.",
                details={"index": idx},
            )

        if resolved_seg_path in file_cache:
            calibration, _internal, raw_arr, align_delta_mm, label_bbox_index = file_cache[resolved_seg_path]
        else:
            _, raw_sha, raw_len, decompressed, compressed = _read_nifti_file_bytes(
                resolved_seg_path
            )
            calibration, internal = parse_and_validate_nifti_header(
                decompressed,
                compressed=compressed,
                source_file_name=source_file_name,
                raw_file_sha256=raw_sha,
                raw_file_byte_length=raw_len,
                expected_reference_dims_xyz=ref_dims,
            )
            align_delta_mm = _compare_mask_grid_against_reference(
                calibration, internal["selectedLps"], ref_valid
            )
            raw_arr = _extract_raw_array_zyx(decompressed, internal, source_file_name)
            label_bbox_index = (
                _index_multilabel_bboxes(raw_arr, calibration)
                if len(segments) > 1
                else None
            )
            file_cache[resolved_seg_path] = (
                calibration,
                internal,
                raw_arr,
                align_delta_mm,
                label_bbox_index,
            )

        crop_copy: np.ndarray | None = None
        if label_value is not None and label_bbox_index is not None:
            # Fast O(bbox) path for multi-label volumes: extract only the tight cropped label box!
            cand_bbox = label_bbox_index.get(label_value)
            if cand_bbox is not None:
                cx0, cx1, cy0, cy1, cz0, cz1 = cand_bbox
                crop_sub = np.ascontiguousarray(
                    (raw_arr[cz0:cz1, cy0:cy1, cx0:cx1] == label_value).astype(np.uint8)
                )
            else:
                crop_sub = None
            try:
                manifest, payload_bytes = encode_mask_checkpoint_from_crop(
                    crop_sub,
                    cand_bbox,
                    reference_grid=ref_valid,
                    segment_number=seg_num,
                    segment_label=safe_label,
                    codec=DEFAULT_MASK_CODEC,
                    compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
                    chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
                )
            except MaskCodecError as exc:
                raise NiftiIoError(
                    exc.code,
                    exc.message,
                    details=exc.details,
                    retryable=exc.retryable,
                    suggestions=exc.suggestions,
                ) from exc
            bbox_raw = manifest["bboxXYZ"]
            if bbox_raw is not None and crop_sub is not None and cand_bbox is not None:
                bx0, bx1, by0, by1, bz0, bz1 = (int(v) for v in bbox_raw)
                crop_copy = np.ascontiguousarray(
                    crop_sub[
                        bz0 - cand_bbox[4] : bz1 - cand_bbox[4],
                        by0 - cand_bbox[2] : by1 - cand_bbox[2],
                        bx0 - cand_bbox[0] : bx1 - cand_bbox[0],
                    ]
                )
        else:
            binary_mask = _extract_binary_mask_zyx(
                raw_arr,
                calibration,
                label_value=label_value,
                source_file_name=source_file_name,
            )
            try:
                manifest, payload_bytes = encode_mask_checkpoint(
                    binary_mask,
                    reference_grid=ref_valid,
                    segment_number=seg_num,
                    segment_label=safe_label,
                    codec=DEFAULT_MASK_CODEC,
                    compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
                    chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
                )
            except MaskCodecError as exc:
                raise NiftiIoError(
                    exc.code,
                    exc.message,
                    details=exc.details,
                    retryable=exc.retryable,
                    suggestions=exc.suggestions,
                ) from exc
            bbox_raw = manifest["bboxXYZ"]
            if bbox_raw is not None:
                bx0, bx1, by0, by1, bz0, bz1 = (int(v) for v in bbox_raw)
                crop_copy = np.ascontiguousarray(binary_mask[bz0:bz1, by0:by1, bx0:bx1])

        manifest_file_name = f"segment_{seg_num}_{segment_id}.d05.manifest.json"
        manifest_bytes = (
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"
        ).encode("utf-8")
        manifest_sha = _atomic_write_bytes(resolved_out / manifest_file_name, manifest_bytes)

        checkpoint_file_name: str | None = None
        checkpoint_sha: str | None = None
        checkpoint_byte_len = len(payload_bytes)
        if not manifest["empty"]:
            checkpoint_file_name = f"segment_{seg_num}_{segment_id}.d05.bin"
            checkpoint_sha = _atomic_write_bytes(
                resolved_out / checkpoint_file_name, payload_bytes
            )

        voxel_count = int(manifest["voxelCount"])
        vol_mm3 = voxel_count * voxel_vol_mm3
        non_empty_slices = (
            int(np.count_nonzero(crop_copy.any(axis=(1, 2))))
            if crop_copy is not None
            else 0
        )
        bbox_half_open = (
            {
                "minXYZ": [bbox_raw[0], bbox_raw[2], bbox_raw[4]],
                "maxXYZ": [bbox_raw[1], bbox_raw[3], bbox_raw[5]],
            }
            if bbox_raw is not None
            else None
        )
        landmarks = (
            _compute_segment_landmarks(
                crop_copy,
                ref_lps,
                segment_id=segment_id,
                segment_number=seg_num,
                label=safe_label,
                origin_zyx=(int(bbox_raw[4]), int(bbox_raw[2]), int(bbox_raw[0])),
            )
            if crop_copy is not None and bbox_raw is not None
            else []
        )

        seg_record: dict[str, Any] = {
            "segmentId": segment_id,
            "segmentNumber": seg_num,
            "label": safe_label,
            "sourceFileName": source_file_name,
            "labelValue": label_value,
            "rawFileSha256": calibration["rawFileSha256"],
            "rawFileByteLength": calibration["rawFileByteLength"],
            "calibration": calibration,
            "gridAlignmentMaxCornerDeltaMm": _round_val(align_delta_mm, 6),
            "voxelCount": voxel_count,
            "volumeMm3": _round_val(vol_mm3, 6),
            "volumeMl": _round_val(vol_mm3 / 1000.0, 6),
            "nonEmptySliceCount": non_empty_slices,
            "empty": bool(manifest["empty"]),
            "boundingBoxXYZHalfOpen": bbox_half_open,
            "logicalMaskSha256": manifest["logicalMaskSha256"],
            "chunkCount": len(manifest["chunks"]),
            "checkpointByteLength": checkpoint_byte_len,
            "stagedCheckpointFileName": checkpoint_file_name,
            "stagedCheckpointSha256": checkpoint_sha,
            "stagedManifestFileName": manifest_file_name,
            "stagedManifestSha256": manifest_sha,
            "stagedManifestByteLength": len(manifest_bytes),
            "landmarks": landmarks,
        }
        if isinstance(seg_spec.get("categoryCodeMeaning"), str) and seg_spec["categoryCodeMeaning"].strip():
            seg_record["categoryCodeMeaning"] = seg_spec["categoryCodeMeaning"].strip()
        if isinstance(seg_spec.get("propertyTypeCodeMeaning"), str) and seg_spec["propertyTypeCodeMeaning"].strip():
            seg_record["propertyTypeCodeMeaning"] = seg_spec["propertyTypeCodeMeaning"].strip()

        decoded_segments_out.append(seg_record)
        if bbox_raw is not None and crop_copy is not None:
            bx0, bx1, by0, by1, bz0, bz1 = (int(v) for v in bbox_raw)
            overlap_inputs.append(
                (seg_num, safe_label, (bx0, bx1, by0, by1, bz0, bz1), crop_copy, voxel_count)
            )
        else:
            overlap_inputs.append((seg_num, safe_label, None, None, voxel_count))

        pct = 15 + int(70 * (idx + 1) / len(segments))
        _progress(pct, "encoding", f"Encoded segment {segment_id} ({voxel_count} voxels).")

    overlaps = _compute_pairwise_overlaps(overlap_inputs, voxel_vol_mm3)

    # Optional caller sample voxel verification across all segments
    sample_checks: list[dict[str, Any]] = []
    if sample_voxels:
        if not isinstance(sample_voxels, list) or len(sample_voxels) > MAX_SAMPLE_VOXELS:
            raise NiftiIoError(
                "INVALID_ARGUMENT",
                f"sampleVoxels must contain at most {MAX_SAMPLE_VOXELS} entries.",
            )
        nx, ny, nz = ref_dims
        for sv in sample_voxels:
            sv_id = str(sv.get("id", "sample"))
            vox = sv.get("voxelXYZ")
            if (
                not isinstance(vox, (list, tuple))
                or len(vox) != 3
                or not all(_is_strict_int(v) for v in vox)
            ):
                raise NiftiIoError(
                    "INVALID_ARGUMENT",
                    "sampleVoxels entries require integer voxelXYZ [x, y, z].",
                )
            vx, vy, vz = int(vox[0]), int(vox[1]), int(vox[2])
            if not (0 <= vx < nx and 0 <= vy < ny and 0 <= vz < nz):
                raise NiftiIoError(
                    "INVALID_ARGUMENT",
                    f"Sample voxel [{vx}, {vy}, {vz}] is out of bounds for grid [{nx}, {ny}, {nz}].",
                )
            world = apply_affine_4x4(ref_lps, [float(vx), float(vy), float(vz)])
            for seg_rec, (_, _, bbox, crop_zyx, _) in zip(decoded_segments_out, overlap_inputs):
                inside = False
                if bbox is not None and crop_zyx is not None:
                    bx0, bx1, by0, by1, bz0, bz1 = bbox
                    if bx0 <= vx < bx1 and by0 <= vy < by1 and bz0 <= vz < bz1:
                        inside = bool(crop_zyx[vz - bz0, vy - by0, vx - bx0] != 0)
                sample_checks.append(
                    {
                        "id": sv_id,
                        "segmentId": seg_rec["segmentId"],
                        "segmentNumber": seg_rec["segmentNumber"],
                        "label": seg_rec["label"],
                        "voxelXYZ": [vx, vy, vz],
                        "worldLPS": [_round_val(v, 6) for v in world],
                        "insideMask": inside,
                    }
                )

    seg_digest_doc = json.dumps(
        {
            "version": 1,
            "dimensionsXYZ": list(ref_dims),
            "segments": [
                {
                    "segmentId": s["segmentId"],
                    "segmentNumber": s["segmentNumber"],
                    "logicalMaskSha256": s["logicalMaskSha256"],
                }
                for s in decoded_segments_out
            ],
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    seg_logical_digest = hashlib.sha256(seg_digest_doc).hexdigest()

    _progress(100, "staged", "NIfTI reference label masks validated and encoded to D05 checkpoints.")
    _log(
        f"[spatial-worker] nifti.decodeMaskSet done segments={len(decoded_segments_out)} "
        f"digest={seg_logical_digest[:12]}"
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "referenceGrid": ref_valid,
        "segmentationLogicalDigestSha256": seg_logical_digest,
        "segments": decoded_segments_out,
        "overlaps": overlaps,
        "sampleChecks": sample_checks,
    }


def run_nifti_inspect_header_operation(raw_payload: Any) -> dict[str, Any]:
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise NiftiIoError(
            exc.code, exc.message, details=exc.details, suggestions=exc.suggestions
        ) from exc

    return inspect_nifti_header(
        raw_payload.get("niftiPath"),
        reference_grid=raw_payload.get("referenceGrid"),
        allowed_input_root=raw_payload.get("allowedInputRoot") or raw_payload.get("allowedRoot"),
    )


def run_nifti_decode_volume_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise NiftiIoError(
            exc.code, exc.message, details=exc.details, suggestions=exc.suggestions
        ) from exc

    return decode_nifti_volume(
        raw_payload.get("niftiPath"),
        raw_payload.get("outputDir"),
        allowed_input_root=raw_payload.get("allowedInputRoot") or raw_payload.get("allowedRoot"),
        allowed_output_root=raw_payload.get("allowedOutputRoot") or raw_payload.get("allowedRoot"),
        emit_progress=emit_progress,
        emit_stderr=emit_stderr,
    )


def run_nifti_decode_mask_set_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise NiftiIoError(
            exc.code, exc.message, details=exc.details, suggestions=exc.suggestions
        ) from exc

    return decode_nifti_mask_set(
        reference_grid=raw_payload.get("referenceGrid"),
        segments=raw_payload.get("segments"),
        output_dir=raw_payload.get("outputDir"),
        allowed_input_root=raw_payload.get("allowedInputRoot") or raw_payload.get("allowedRoot"),
        allowed_output_root=raw_payload.get("allowedOutputRoot") or raw_payload.get("allowedRoot"),
        sample_voxels=raw_payload.get("sampleVoxels"),
        emit_progress=emit_progress,
        emit_stderr=emit_stderr,
    )


# --- Low-level NIfTI-1 / NIfTI-2 Writers & Traceable Real-Case Converter ---


def _rotation_matrix_to_nifti_quaternion(rot: np.ndarray) -> tuple[float, float, float]:
    """Convert a proper 3x3 rotation matrix (det == +1) into NIfTI (quatern_b, c, d) with a >= 0."""
    r = rot.astype(np.float64)
    trace = r[0, 0] + r[1, 1] + r[2, 2]
    if trace > 0.0:
        s = 2.0 * math.sqrt(trace + 1.0)
        a = 0.25 * s
        b = (r[2, 1] - r[1, 2]) / s
        c = (r[0, 2] - r[2, 0]) / s
        d = (r[1, 0] - r[0, 1]) / s
    elif r[0, 0] >= r[1, 1] and r[0, 0] >= r[2, 2]:
        s = 2.0 * math.sqrt(max(0.0, 1.0 + r[0, 0] - r[1, 1] - r[2, 2]))
        a = (r[2, 1] - r[1, 2]) / s
        b = 0.25 * s
        c = (r[0, 1] + r[1, 0]) / s
        d = (r[0, 2] + r[2, 0]) / s
    elif r[1, 1] >= r[2, 2]:
        s = 2.0 * math.sqrt(max(0.0, 1.0 + r[1, 1] - r[0, 0] - r[2, 2]))
        a = (r[0, 2] - r[2, 0]) / s
        b = (r[0, 1] + r[1, 0]) / s
        c = 0.25 * s
        d = (r[1, 2] + r[2, 1]) / s
    else:
        s = 2.0 * math.sqrt(max(0.0, 1.0 + r[2, 2] - r[0, 0] - r[1, 1]))
        a = (r[1, 0] - r[0, 1]) / s
        b = (r[0, 2] + r[2, 0]) / s
        c = (r[1, 2] + r[2, 1]) / s
        d = 0.25 * s

    if a < 0.0:
        b, c, d = -b, -c, -d
    return float(b), float(c), float(d)


def _decompose_ras_affine_for_qform(
    affine_ras: np.ndarray,
) -> tuple[float, tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]]:
    linear = affine_ras[:3, :3].astype(np.float64)
    sx = float(np.linalg.norm(linear[:, 0]))
    sy = float(np.linalg.norm(linear[:, 1]))
    sz = float(np.linalg.norm(linear[:, 2]))
    r = np.column_stack([linear[:, 0] / sx, linear[:, 1] / sy, linear[:, 2] / sz])
    det = float(np.linalg.det(r))
    qfac = 1.0
    if det < 0.0:
        qfac = -1.0
        r[:, 2] = -r[:, 2]
    qb, qc, qd = _rotation_matrix_to_nifti_quaternion(r)
    qoffset = (float(affine_ras[0, 3]), float(affine_ras[1, 3]), float(affine_ras[2, 3]))
    return qfac, (sx, sy, sz), (qb, qc, qd), qoffset


def compute_center50_robust_percentiles(
    arr: np.ndarray,
    *,
    scl_slope: float = 1.0,
    scl_inter: float = 0.0,
) -> tuple[float, float] | None:
    """Shared NiiVue-style center-50% robust 2%-98% percentile window helper (2D or 3D).

    Crops the central 50% sub-region ONCE before float64 scaling, excluding dominant
    zero-signal air background on non-negative MRI volumes while preserving CT HU volumes
    (where air is negative ~ -1024 HU). Returns `(p2, p98)` or `None`.
    """
    if arr.size == 0:
        return None
    slices = tuple(
        slice(0, length)
        if length < 4
        else slice(length // 4, max(length // 4 + 1, length - length // 4))
        for length in arr.shape
    )
    center_raw = arr[slices]
    if scl_slope != 1.0 or scl_inter != 0.0:
        center = center_raw.astype(np.float64) * float(scl_slope) + float(scl_inter)
    else:
        center = center_raw.astype(np.float64, copy=False)
    finite_center = center[np.isfinite(center)]
    if finite_center.size == 0:
        return None
    c_min = float(np.min(finite_center))
    nonzero = finite_center[np.abs(finite_center) > 1e-12]
    zero_fraction = float(finite_center.size - nonzero.size) / float(finite_center.size)
    sample_vals = (
        nonzero
        if (c_min >= -1e-6 and zero_fraction > 0.15 and nonzero.size >= 8)
        else finite_center
    )
    p2, p98 = np.percentile(sample_vals, [2.0, 98.0])
    p2_f, p98_f = float(p2), float(p98)
    if not (math.isfinite(p2_f) and math.isfinite(p98_f)):
        return None
    return p2_f, p98_f


def compute_nifti_intensity_calibration(
    arr_zyx: np.ndarray,
    *,
    scl_slope: float = 1.0,
    scl_inter: float = 0.0,
    cal_min: float | None = None,
    cal_max: float | None = None,
    scaled_min: float | None = None,
    scaled_max: float | None = None,
    dtype_name: str | None = None,
) -> dict[str, Any]:
    """Compute NiiVue-style center-50% robust 2%-98% percentile windowing + NIfTI cal_min/cal_max."""
    if scaled_min is None or scaled_max is None:
        arr_min = float(arr_zyx.min()) * float(scl_slope) + float(scl_inter)
        arr_max = float(arr_zyx.max()) * float(scl_slope) + float(scl_inter)
        global_min = _norm_zero(min(arr_min, arr_max))
        global_max = _norm_zero(max(arr_min, arr_max))
    else:
        global_min = _norm_zero(float(scaled_min))
        global_max = _norm_zero(float(scaled_max))

    robust = compute_center50_robust_percentiles(
        arr_zyx, scl_slope=scl_slope, scl_inter=scl_inter
    )
    if robust is not None:
        robust_min = _round_val(robust[0], 6)
        robust_max = _round_val(robust[1], 6)
    else:
        robust_min = global_min
        robust_max = global_max

    effective_dtype = dtype_name or str(arr_zyx.dtype)
    bogus_u8_cal = (
        effective_dtype != "uint8"
        and cal_min is not None
        and cal_max is not None
        and math.isfinite(float(cal_min))
        and math.isfinite(float(cal_max))
        and abs(float(cal_min)) <= 1e-6
        and abs(float(cal_max) - 255.0) <= 1e-6
    )
    valid_cal = (
        not bogus_u8_cal
        and cal_min is not None
        and cal_max is not None
        and math.isfinite(float(cal_min))
        and math.isfinite(float(cal_max))
        and float(cal_max) > float(cal_min)
    )
    cal_min_out = _round_val(float(cal_min), 6) if valid_cal else None
    cal_max_out = _round_val(float(cal_max), 6) if valid_cal else None

    if valid_cal:
        assert cal_min_out is not None and cal_max_out is not None
        source = "cal_minmax"
        rec_ww = max(cal_max_out - cal_min_out, 1e-6)
        rec_wl = (cal_min_out + cal_max_out) * 0.5
    elif robust_max > robust_min:
        source = "robust_center50_p2_p98"
        rec_ww = max(robust_max - robust_min, 1e-6)
        rec_wl = (robust_min + robust_max) * 0.5
    else:
        source = "minmax"
        rec_ww = max(global_max - global_min, 1.0)
        rec_wl = (global_min + global_max) * 0.5

    return {
        "calMin": cal_min_out,
        "calMax": cal_max_out,
        "robustMin": robust_min,
        "robustMax": robust_max,
        "recommendedWindowWidth": _round_val(rec_ww, 6),
        "recommendedWindowLevel": _round_val(rec_wl, 6),
        "source": source,
    }


def write_nifti_file(
    out_path: str | pathlib.Path,
    array_zyx: np.ndarray,
    affine_ras: np.ndarray,
    *,
    nifti_version: int = 1,
    qform_code: int = 1,
    sform_code: int = 1,
    qform_ras: np.ndarray | None = None,
    sform_ras: np.ndarray | None = None,
    spatial_unit_code: int = 2,
    temporal_unit_code: int = 0,
    scl_slope: float = 0.0,
    scl_inter: float = 0.0,
    cal_min: float = 0.0,
    cal_max: float = 0.0,
    descrip: str = "",
    dim4_length: int | None = None,
    tr_value: float = 0.0,
    endian: str = "<",
    compress: bool | None = None,
) -> pathlib.Path:
    """Write a deterministic NIfTI-1 or NIfTI-2 .nii/.nii.gz file for export, testing, & traceable generation."""
    target = pathlib.Path(out_path)
    if compress is None:
        compress = target.name.lower().endswith(".gz")

    dtype_map: dict[np.dtype[Any], tuple[int, int, str]] = {
        np.dtype("uint8"): (2, 8, "u1"),
        np.dtype("int8"): (256, 8, "i1"),
        np.dtype("int16"): (4, 16, "i2"),
        np.dtype("uint16"): (512, 16, "u2"),
        np.dtype("int32"): (8, 32, "i4"),
        np.dtype("uint32"): (768, 32, "u4"),
        np.dtype("float32"): (16, 32, "f4"),
        np.dtype("float64"): (64, 64, "f8"),
    }
    base_dtype = np.dtype(array_zyx.dtype.name)
    if base_dtype not in dtype_map:
        raise ValueError(f"Unsupported array dtype for write_nifti_file: {array_zyx.dtype}")
    dt_code, bitpix, np_code = dtype_map[base_dtype]

    if array_zyx.ndim == 4:
        nt, nz, ny, nx = (int(v) for v in array_zyx.shape)
        ndim_hdr = 4
        dim4 = nt
    elif array_zyx.ndim == 3:
        nz, ny, nx = (int(v) for v in array_zyx.shape)
        if dim4_length is not None and int(dim4_length) > 1:
            ndim_hdr = 4
            dim4 = int(dim4_length)
        else:
            ndim_hdr = 3
            dim4 = 1
    else:
        raise ValueError(f"write_nifti_file expects a 3D or 4D array, got ndim={array_zyx.ndim}")

    q_mat = (qform_ras if qform_ras is not None else affine_ras).astype(np.float64)
    s_mat = (sform_ras if sform_ras is not None else affine_ras).astype(np.float64)
    qfac, (sx, sy, sz), (qb, qc, qd), (qx, qy, qz) = _decompose_ras_affine_for_qform(q_mat)
    xyzt_code = (int(spatial_unit_code) & 0x07) | (int(temporal_unit_code) & 0x38)
    desc_bytes = sanitize_public_text(descrip, "").encode("ascii", errors="replace")[:80]

    if nifti_version == 1:
        hdr = bytearray(352)  # 348 header + 4-byte empty extension marker
        struct.pack_into(f"{endian}i", hdr, 0, 348)
        struct.pack_into(f"{endian}8h", hdr, 40, ndim_hdr, nx, ny, nz, dim4, 1, 1, 1)
        struct.pack_into(f"{endian}2h", hdr, 70, dt_code, bitpix)
        struct.pack_into(f"{endian}8f", hdr, 76, qfac, sx, sy, sz, float(tr_value), 0.0, 0.0, 0.0)
        struct.pack_into(f"{endian}3f", hdr, 108, 352.0, float(scl_slope), float(scl_inter))
        struct.pack_into("B", hdr, 123, xyzt_code & 0xFF)
        struct.pack_into(f"{endian}2f", hdr, 124, float(cal_max), float(cal_min))
        if desc_bytes:
            hdr[148 : 148 + len(desc_bytes)] = desc_bytes
        struct.pack_into(f"{endian}2h", hdr, 252, int(qform_code), int(sform_code))
        struct.pack_into(f"{endian}6f", hdr, 256, qb, qc, qd, qx, qy, qz)
        struct.pack_into(f"{endian}4f", hdr, 280, *[float(v) for v in s_mat[0, :]])
        struct.pack_into(f"{endian}4f", hdr, 296, *[float(v) for v in s_mat[1, :]])
        struct.pack_into(f"{endian}4f", hdr, 312, *[float(v) for v in s_mat[2, :]])
        hdr[344:348] = b"n+1\x00"
    elif nifti_version == 2:
        hdr = bytearray(544)  # 540 header + 4-byte empty extension marker
        struct.pack_into(f"{endian}i", hdr, 0, 540)
        hdr[4:12] = b"n+2\x00\r\n\x1a\n"
        struct.pack_into(f"{endian}2h", hdr, 12, dt_code, bitpix)
        struct.pack_into(f"{endian}8q", hdr, 16, ndim_hdr, nx, ny, nz, dim4, 1, 1, 1)
        struct.pack_into(f"{endian}8d", hdr, 104, qfac, sx, sy, sz, float(tr_value), 0.0, 0.0, 0.0)
        struct.pack_into(f"{endian}q", hdr, 168, 544)
        struct.pack_into(f"{endian}2d", hdr, 176, float(scl_slope), float(scl_inter))
        struct.pack_into(f"{endian}2d", hdr, 192, float(cal_max), float(cal_min))
        if desc_bytes:
            hdr[240 : 240 + len(desc_bytes)] = desc_bytes
        struct.pack_into(f"{endian}2i", hdr, 344, int(qform_code), int(sform_code))
        struct.pack_into(f"{endian}6d", hdr, 352, qb, qc, qd, qx, qy, qz)
        struct.pack_into(f"{endian}4d", hdr, 400, *[float(v) for v in s_mat[0, :]])
        struct.pack_into(f"{endian}4d", hdr, 432, *[float(v) for v in s_mat[1, :]])
        struct.pack_into(f"{endian}4d", hdr, 464, *[float(v) for v in s_mat[2, :]])
        struct.pack_into(f"{endian}i", hdr, 500, xyzt_code)
    else:
        raise ValueError(f"nifti_version must be 1 or 2, got {nifti_version}")

    data_bytes = np.ascontiguousarray(array_zyx, dtype=np.dtype(f"{endian}{np_code}")).tobytes(order="C")
    full_bytes = bytes(hdr) + data_bytes

    target.parent.mkdir(parents=True, exist_ok=True)
    if compress:
        buf = io.BytesIO()
        with gzip.GzipFile(filename="", mode="wb", fileobj=buf, mtime=0) as gz:
            gz.write(full_bytes)
        _atomic_write_bytes(target, buf.getvalue())
    else:
        _atomic_write_bytes(target, full_bytes)
    return target


def export_nifti_volume(
    payload: dict[str, Any],
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Export a pinned 3D volume as lossless NIfTI-1/NIfTI-2 (.nii.gz or .nii) with LPS->RAS+ verification."""
    if not isinstance(payload, dict):
        raise NiftiIoError("INVALID_ARGUMENT", "export.volumeNifti payload must be a JSON object.")
    try:
        check_schema_version(payload, SCHEMA_VERSION)
        grid = validate_regular_grid(payload.get("grid"))
    except GeometryValidationError as exc:
        raise NiftiIoError(exc.code, exc.message, details=exc.details) from exc

    export_id = str(payload.get("exportId") or "").strip()
    if not export_id:
        raise NiftiIoError("INVALID_ARGUMENT", "exportId must be a non-empty string.")
    compression = str(payload.get("compression") or "gzip").strip()
    if compression not in ("gzip", "none"):
        raise NiftiIoError("UNSUPPORTED_FORMAT", f"Unsupported NIfTI compression '{compression}'.")
    nifti_version_str = str(payload.get("niftiVersion") or "nifti-1").strip()
    if nifti_version_str not in ("nifti-1", "nifti-2"):
        raise NiftiIoError("UNSUPPORTED_FORMAT", f"Unsupported NIfTI version '{nifti_version_str}'.")
    nifti_version_int = 1 if nifti_version_str == "nifti-1" else 2

    allowed_in = payload.get("allowedInputRoot")
    allowed_out = payload.get("allowedOutputRoot")
    vol_path = _resolve_authorized_path(
        payload.get("volumeBinaryPath"),
        allowed_root=allowed_in,
        label="volumeBinaryPath",
    )
    output_dir = _resolve_authorized_path(
        payload.get("outputDir"),
        allowed_root=allowed_out,
        label="outputDir",
    )
    output_dir.mkdir(parents=True, exist_ok=True)

    if is_cancelled is not None and is_cancelled():
        raise NiftiIoError("CANCELLED", "export.volumeNifti was cancelled before reading volume.")

    if not vol_path.exists() or not vol_path.is_file():
        raise NiftiIoError(
            "CORRUPT_ASSET",
            "Source volume binary asset is missing from immutable storage.",
            details={"reason": "MISSING_VOLUME_ASSET"},
        )

    nx, ny, nz = (int(v) for v in grid["dimensionsXYZ"])
    dtype_name = str(grid["dtype"])
    dtype_to_le: dict[str, tuple[str, int]] = {
        "uint8": ("<u1", 1),
        "int16": ("<i2", 2),
        "uint16": ("<u2", 2),
        "float32": ("<f4", 4),
    }
    if dtype_name not in dtype_to_le:
        raise NiftiIoError("UNSUPPORTED_FORMAT", f"Unsupported volume dtype '{dtype_name}'.")
    le_dtype, bpp = dtype_to_le[dtype_name]
    expected_bytes = nx * ny * nz * bpp
    actual_bytes = int(vol_path.stat().st_size)
    if actual_bytes != expected_bytes:
        raise NiftiIoError(
            "CORRUPT_ASSET",
            f"Volume binary byte length ({actual_bytes}) does not match expected {expected_bytes}.",
            details={"reason": "VOLUME_BYTE_LENGTH_MISMATCH"},
        )

    from .spatial_compute import resolve_worker_memory_budget

    budget_bytes, reserved_bytes, available_heavy, _ = resolve_worker_memory_budget(
        payload.get("limits")
    )
    estimated_bytes = max(262_144, expected_bytes * 3 + 262_144)
    if estimated_bytes > available_heavy:
        raise NiftiIoError(
            "LIMIT_EXCEEDED",
            f"export.volumeNifti estimated {estimated_bytes} bytes exceeds available heavy worker budget ({available_heavy} bytes).",
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": estimated_bytes,
                "budgetBytes": budget_bytes,
                "reservedInteractiveBytes": reserved_bytes,
                "availableHeavyBytes": available_heavy,
            },
        )

    if emit_progress is not None:
        emit_progress(15, "reading", "Loading pinned volume binary and LPS spatial grid.")

    raw_bytes = vol_path.read_bytes()
    arr_zyx = np.frombuffer(raw_bytes, dtype=le_dtype).reshape((nz, ny, nx))

    raw_slope = payload.get("rescaleSlope")
    raw_inter = payload.get("rescaleIntercept")
    scl_slope = float(raw_slope) if raw_slope is not None and math.isfinite(float(raw_slope)) and float(raw_slope) != 0.0 else 1.0
    scl_inter = float(raw_inter) if raw_inter is not None and math.isfinite(float(raw_inter)) else 0.0

    out_arr = arr_zyx
    out_dtype_name = dtype_name
    raw_slice_rescale = payload.get("sliceRescale")
    if isinstance(raw_slice_rescale, list) and len(raw_slice_rescale) > 0:
        slopes = np.full(nz, scl_slope, dtype=np.float64)
        inters = np.full(nz, scl_inter, dtype=np.float64)
        for entry in raw_slice_rescale:
            if not isinstance(entry, dict):
                continue
            zi = entry.get("zIndex")
            sl = entry.get("slope")
            ic = entry.get("intercept")
            if _is_strict_int(zi) and 0 <= zi < nz and sl is not None and ic is not None:
                slopes[zi] = float(sl)
                inters[zi] = float(ic)
        if np.allclose(slopes, slopes[0], rtol=0.0, atol=1e-12) and np.allclose(inters, inters[0], rtol=0.0, atol=1e-12):
            scl_slope = _norm_zero(float(slopes[0]))
            scl_inter = _norm_zero(float(inters[0]))
        else:
            # Per-slice varying rescale: materialize calibrated float32 so no slice loses calibration!
            out_arr = np.ascontiguousarray(
                (arr_zyx.astype(np.float64) * slopes[:, None, None] + inters[:, None, None]).astype(np.float32),
                dtype="<f4",
            )
            out_dtype_name = "float32"
            scl_slope = 1.0
            scl_inter = 0.0

    raw_cal_min = payload.get("calMin")
    raw_cal_max = payload.get("calMax")
    has_cal = (
        raw_cal_min is not None
        and raw_cal_max is not None
        and math.isfinite(float(raw_cal_min))
        and math.isfinite(float(raw_cal_max))
        and float(raw_cal_max) > float(raw_cal_min)
    )
    cal_min_hdr = float(raw_cal_min) if has_cal else 0.0
    cal_max_hdr = float(raw_cal_max) if has_cal else 0.0

    v2w_lps = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    _validate_invertible_affine(v2w_lps, "voxelToWorld", "volume.nii")
    v2w_ras = RAS_TO_LPS_4X4 @ v2w_lps

    col_norms = [float(np.linalg.norm(v2w_ras[:3, i])) for i in range(3)]
    u_cols = [v2w_ras[:3, i] / col_norms[i] for i in range(3)]
    max_ortho_dot = max(
        abs(float(np.dot(u_cols[0], u_cols[1]))),
        abs(float(np.dot(u_cols[0], u_cols[2]))),
        abs(float(np.dot(u_cols[1], u_cols[2]))),
    )
    has_shear = max_ortho_dot > AFFINE_SHEAR_ORTHOGONALITY_TOLERANCE
    qform_code = 0 if has_shear else 1
    sform_code = 1

    if is_cancelled is not None and is_cancelled():
        raise NiftiIoError("CANCELLED", "export.volumeNifti was cancelled before writing NIfTI.")

    if emit_progress is not None:
        emit_progress(50, "encoding", "Writing lossless NIfTI volume with LPS->RAS+ sform/qform.")

    ext = ".nii.gz" if compression == "gzip" else ".nii"
    media_type = "application/gzip" if compression == "gzip" else "application/octet-stream"
    nifti_file_name = f"volume{ext}"
    nifti_target_path = output_dir / nifti_file_name

    write_nifti_file(
        nifti_target_path,
        out_arr,
        v2w_ras,
        nifti_version=nifti_version_int,
        qform_code=qform_code,
        sform_code=sform_code,
        spatial_unit_code=2,
        scl_slope=scl_slope,
        scl_inter=scl_inter,
        cal_min=cal_min_hdr,
        cal_max=cal_max_hdr,
        descrip=f"MedicalSpatial {export_id}",
        compress=(compression == "gzip"),
    )

    if emit_progress is not None:
        emit_progress(80, "verifying", "Verifying NIfTI header geometry and exact voxel parity.")

    # Self-verify round-trip: header LPS alignment <= 1e-4 mm & exact voxel byte parity!
    verify_grid = {**grid, "dtype": out_dtype_name}
    inspected = inspect_nifti_header(
        nifti_target_path,
        reference_grid=verify_grid,
        allowed_input_root=output_dir,
    )
    if not inspected.get("valid"):
        raise NiftiIoError(
            "WORKER_FAILED",
            "Staged volume NIfTI failed independent header verification.",
            details={"reason": "VOLUME_NIFTI_VERIFY_FAILED", "diagnostic": inspected.get("diagnostic")},
        )
    corner_delta_mm = _norm_zero(float(inspected.get("gridAlignmentMaxCornerDeltaMm") or 0.0))
    # NIfTI-1 encodes affine rows as float32 (~1e-7 relative precision => up to ~1e-3 mm at large offsets),
    # whereas NIfTI-2 uses float64 (<= 1e-4 mm). Match nifti_io.QFORM_SFORM_CORNER_TOLERANCE_MM & export_io.py.
    verify_tol_mm = (
        QFORM_SFORM_CORNER_TOLERANCE_MM
        if nifti_version_int == 1
        else INDEX_WORLD_ROUNDTRIP_TOLERANCE_MM
    )
    if corner_delta_mm > verify_tol_mm:
        raise NiftiIoError(
            "SPATIAL_MISMATCH",
            f"Exported NIfTI volume round-trip corner delta ({corner_delta_mm:.6f} mm) exceeds {verify_tol_mm} mm tolerance.",
            details={
                "reason": "VOLUME_NIFTI_GEOMETRY_DRIFT",
                "cornerDeltaMm": corner_delta_mm,
                "toleranceMm": verify_tol_mm,
            },
        )

    staged_nifti_bytes = nifti_target_path.read_bytes()
    nifti_sha = _sha256_bytes(staged_nifti_bytes)
    decompressed_verify = (
        gzip.decompress(staged_nifti_bytes)
        if compression == "gzip"
        else staged_nifti_bytes
    )
    vox_off = int(inspected["calibration"]["voxOffset"])
    expected_out_bytes = np.ascontiguousarray(out_arr).tobytes(order="C")
    readback_bytes = decompressed_verify[vox_off : vox_off + len(expected_out_bytes)]
    if readback_bytes != expected_out_bytes:
        raise NiftiIoError(
            "WORKER_FAILED",
            "Exported NIfTI volume failed exact byte-for-byte voxel parity verification.",
            details={"reason": "VOLUME_NIFTI_VOXEL_PARITY_MISMATCH"},
        )

    spatial_summary = {
        "coordinateSystem": "LPS",
        "niftiCoordinateSystem": "RAS+",
        "rasToLpsConversion": "diag(-1,-1,1,1)",
        "unit": "mm",
        "frameId": str(grid["spatial"]["frameId"]),
        **(
            {"dicomFrameOfReferenceUID": str(grid["spatial"]["dicomFrameOfReferenceUID"])}
            if grid["spatial"].get("dicomFrameOfReferenceUID")
            else {}
        ),
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": _mat_to_list(v2w_lps),
        "voxelToWorldRas": _mat_to_list(v2w_ras),
        "spacingMm": [_norm_zero(v) for v in col_norms],
        "hasShear": has_shear,
        "qformCode": qform_code,
        "sformCode": sform_code,
        "qformOmittedDueToShear": has_shear,
    }

    manifest_file_name = "volume-export-manifest.json"
    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "format": "nifti-volume-v1",
        "exportId": export_id,
        "nonClinicalNotice": str(payload.get("nonClinicalNotice") or ""),
        "sourceVolume": payload["sourceVolume"],
        "approvalStatus": payload["approvalStatus"],
        "spatial": spatial_summary,
        "dtype": out_dtype_name,
        "sclSlope": _norm_zero(scl_slope),
        "sclIntercept": _norm_zero(scl_inter),
        "calMin": _norm_zero(cal_min_hdr) if has_cal else None,
        "calMax": _norm_zero(cal_max_hdr) if has_cal else None,
        "modality": payload.get("modality"),
        "intensityUnit": payload.get("intensityUnit"),
        "niftiFile": {
            "fileName": nifti_file_name,
            "sha256": nifti_sha,
            "byteLength": len(staged_nifti_bytes),
            "mediaType": media_type,
            "compression": compression,
            "niftiVersion": nifti_version_str,
            "verifiedCornerMaxDeltaMm": _round_val(corner_delta_mm, 8),
            "verifiedExactVoxelParity": True,
        },
        "provenance": payload["provenance"],
    }

    manifest_bytes = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    manifest_sha = _atomic_write_bytes(output_dir / manifest_file_name, manifest_bytes)

    staged_files = [
        {
            "fileName": nifti_file_name,
            "role": "nifti-volume",
            "sha256": nifti_sha,
            "byteLength": len(staged_nifti_bytes),
            "mediaType": media_type,
        },
        {
            "fileName": manifest_file_name,
            "role": "nifti-volume-manifest",
            "sha256": manifest_sha,
            "byteLength": len(manifest_bytes),
            "mediaType": "application/json",
        },
    ]

    if emit_progress is not None:
        emit_progress(100, "staged", "Lossless NIfTI volume exported and verified.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "exportId": export_id,
        "spatial": spatial_summary,
        "niftiFileName": nifti_file_name,
        "niftiSha256": nifti_sha,
        "niftiByteLength": len(staged_nifti_bytes),
        "manifestFileName": manifest_file_name,
        "manifestSha256": manifest_sha,
        "manifestByteLength": len(manifest_bytes),
        "manifest": manifest,
        "stagedFiles": staged_files,
    }


def _slugify_label(label: str) -> str:
    slug = "".join(ch.lower() if ch.isalnum() else "_" for ch in label).strip("_")
    while "__" in slug:
        slug = slug.replace("__", "_")
    return slug or "segment"


def export_paired_nifti_from_decoded(
    decoded_dir: str | pathlib.Path,
    output_dir: str | pathlib.Path,
) -> dict[str, Any]:
    """Generate traceable paired NIfTI (.nii.gz) inputs + orientation-flip & conflict variants
    from a decoded TCIA CRLM-CT-1005 directory (ct-manifest.json, ct.int16.bin, seg-manifest.json,
    masks/segment_*.u8.bin) using SimpleITK.

    Writes:
    - ct.nii.gz (exact int16 HU volume on canonical LPS->RAS grid)
    - masks/segment_<n>_<slug>.nii.gz (independent per-object uint8 {0, 1} masks)
    - variants/ct_flipped_x.nii.gz (X-flipped storage array with compensated affine -> same world LPS)
    - variants/mask_flipped_x_mismatch.nii.gz (X-flipped mask on flipped grid -> triggers SPATIAL_MISMATCH)
    - variants/ct_conflicting_qform_sform.nii.gz (srow_x[3] shifted by +5.0 mm -> triggers QFORM_SFORM_CONFLICT)
    - conversion-manifest.json (zero host paths, full tool versions, digests, grid & semantics)
    """
    import SimpleITK as sitk

    dec_root = pathlib.Path(decoded_dir).resolve()
    out_root = pathlib.Path(output_dir).resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    masks_out_dir = out_root / "masks"
    variants_out_dir = out_root / "variants"
    masks_out_dir.mkdir(parents=True, exist_ok=True)
    variants_out_dir.mkdir(parents=True, exist_ok=True)

    ct_manifest = json.loads((dec_root / "ct-manifest.json").read_text(encoding="utf-8"))
    seg_manifest = json.loads((dec_root / "seg-manifest.json").read_text(encoding="utf-8"))

    grid = ct_manifest["grid"]
    nx, ny, nz = (int(v) for v in grid["dimensionsXYZ"])
    mat_lps = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    mat_ras = RAS_TO_LPS_4X4 @ mat_lps

    sx = float(np.linalg.norm(mat_lps[:3, 0]))
    sy = float(np.linalg.norm(mat_lps[:3, 1]))
    sz = float(np.linalg.norm(mat_lps[:3, 2]))
    direction = np.column_stack(
        [mat_lps[:3, 0] / sx, mat_lps[:3, 1] / sy, mat_lps[:3, 2] / sz]
    )
    origin_lps = (float(mat_lps[0, 3]), float(mat_lps[1, 3]), float(mat_lps[2, 3]))
    spacing_mm = (sx, sy, sz)
    direction_tuple = tuple(float(v) for v in direction.reshape(9))

    # Load raw int16 CT and convert to exact int16 HU using uniform rescale (1.0, -1024.0)
    ct_bin_path = dec_root / ct_manifest["relativeBinaryPath"]
    ct_raw_bytes = ct_bin_path.read_bytes()
    ct_raw_sha = _sha256_bytes(ct_raw_bytes)
    ct_raw = np.frombuffer(ct_raw_bytes, dtype="<i2").reshape((nz, ny, nx))
    slope = float(ct_manifest["rescaleSlopeRange"][0])
    inter = float(ct_manifest["rescaleInterceptRange"][0])
    ct_hu_i32 = np.rint(ct_raw.astype(np.float64) * slope + inter).astype(np.int32)
    ct_hu = np.ascontiguousarray(ct_hu_i32.astype(np.int16))

    ct_sitk = sitk.GetImageFromArray(ct_hu)
    ct_sitk.SetOrigin(origin_lps)
    ct_sitk.SetSpacing(spacing_mm)
    ct_sitk.SetDirection(direction_tuple)
    ct_nii_path = out_root / "ct.nii.gz"
    sitk.WriteImage(ct_sitk, str(ct_nii_path), useCompression=True)
    ct_nii_bytes = ct_nii_path.read_bytes()

    # Export independent per-object binary masks via SimpleITK
    exported_segments: list[dict[str, Any]] = []
    first_nonempty_mask: np.ndarray | None = None
    first_nonempty_label = ""
    for seg in seg_manifest["segments"]:
        seg_num = int(seg["segmentNumber"])
        seg_label = str(seg["segmentLabel"])
        slug = _slugify_label(seg_label)
        rel_src = seg["relativeMaskPath"]
        mask_raw_bytes = (dec_root / rel_src).read_bytes()
        mask_arr = np.frombuffer(mask_raw_bytes, dtype=np.uint8).reshape((nz, ny, nx))
        if first_nonempty_mask is None and seg_num == 5:
            first_nonempty_mask = mask_arr
            first_nonempty_label = seg_label

        mask_sitk = sitk.GetImageFromArray(mask_arr)
        mask_sitk.SetOrigin(origin_lps)
        mask_sitk.SetSpacing(spacing_mm)
        mask_sitk.SetDirection(direction_tuple)
        mask_rel_name = f"segment_{seg_num}_{slug}.nii.gz"
        mask_out_path = masks_out_dir / mask_rel_name
        sitk.WriteImage(mask_sitk, str(mask_out_path), useCompression=True)
        mask_nii_bytes = mask_out_path.read_bytes()

        exported_segments.append(
            {
                "segmentId": f"seg-{seg_num}-{slug}",
                "segmentNumber": seg_num,
                "label": seg_label,
                "categoryCodeMeaning": seg.get("categoryCodeMeaning"),
                "propertyTypeCodeMeaning": seg.get("propertyTypeCodeMeaning"),
                "sourceMaskFileSha256": seg["maskFileSha256"],
                "sourceLogicalMaskSha256": seg["logicalMaskSha256"],
                "expectedVoxelCount": int(seg["voxelCount"]),
                "expectedVolumeMm3": float(seg["volumeMm3"]),
                "relativeNiftiPath": f"masks/{mask_rel_name}",
                "fileName": mask_rel_name,
                "niftiSha256": _sha256_bytes(mask_nii_bytes),
                "niftiByteLength": len(mask_nii_bytes),
            }
        )

    # Variant 1: Orientation-flipped CT along X with compensated origin & -X direction (same world LPS!)
    ct_flipped_x = np.ascontiguousarray(ct_hu[:, :, ::-1])
    flipped_origin_lps = tuple(apply_affine_4x4(mat_lps, [float(nx - 1), 0.0, 0.0]))
    flipped_dir = direction.copy()
    flipped_dir[:, 0] = -flipped_dir[:, 0]
    flipped_sitk = sitk.GetImageFromArray(ct_flipped_x)
    flipped_sitk.SetOrigin(flipped_origin_lps)
    flipped_sitk.SetSpacing(spacing_mm)
    flipped_sitk.SetDirection(tuple(float(v) for v in flipped_dir.reshape(9)))
    ct_flipped_path = variants_out_dir / "ct_flipped_x.nii.gz"
    sitk.WriteImage(flipped_sitk, str(ct_flipped_path), useCompression=True)
    ct_flipped_bytes = ct_flipped_path.read_bytes()

    # Variant 2: X-flipped mask (same 512x512x141 shape as ct.nii.gz, but flipped X affine -> SPATIAL_MISMATCH)
    if first_nonempty_mask is None:
        first_nonempty_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
        first_nonempty_label = "Empty"
    mask_flipped_x = np.ascontiguousarray(first_nonempty_mask[:, :, ::-1])
    mask_flipped_sitk = sitk.GetImageFromArray(mask_flipped_x)
    mask_flipped_sitk.SetOrigin(flipped_origin_lps)
    mask_flipped_sitk.SetSpacing(spacing_mm)
    mask_flipped_sitk.SetDirection(tuple(float(v) for v in flipped_dir.reshape(9)))
    mask_flipped_path = variants_out_dir / "mask_flipped_x_mismatch.nii.gz"
    sitk.WriteImage(mask_flipped_sitk, str(mask_flipped_path), useCompression=True)
    mask_flipped_bytes = mask_flipped_path.read_bytes()

    # Variant 3: Deliberately conflicting qform vs sform (+5.0 mm shift in srow_x[3])
    with gzip.GzipFile(fileobj=io.BytesIO(ct_nii_bytes), mode="rb") as gz:
        conflict_raw = bytearray(gz.read())
    orig_srow_x = struct.unpack_from("<4f", conflict_raw, 280)
    struct.pack_into(
        "<4f",
        conflict_raw,
        280,
        orig_srow_x[0],
        orig_srow_x[1],
        orig_srow_x[2],
        orig_srow_x[3] + 5.0,
    )
    conflict_buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=conflict_buf, mtime=0) as gz:
        gz.write(bytes(conflict_raw))
    ct_conflict_path = variants_out_dir / "ct_conflicting_qform_sform.nii.gz"
    conflict_bytes = conflict_buf.getvalue()
    _atomic_write_bytes(ct_conflict_path, conflict_bytes)

    manifest: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "sourceCase": {
            "patientId": ct_manifest.get("patientId"),
            "studyInstanceUID": ct_manifest["studyInstanceUID"],
            "seriesInstanceUID": ct_manifest["seriesInstanceUID"],
            "frameOfReferenceUID": ct_manifest["frameOfReferenceUID"],
            "sourceSeriesDigestSha256": ct_manifest["sourceSeriesDigestSha256"],
            "sourceCtRawBinarySha256": ct_raw_sha,
            "sourceSegSha256": seg_manifest["caseSummary"]["segSourceSha256"],
            "sourceRescaleSlope": slope,
            "sourceRescaleIntercept": inter,
            "intensityConversion": "Exact int16 HU (raw * 1.0 - 1024.0), lossless within [-32768, 32767]",
        },
        "conversionTools": {
            "SimpleITK": sitk.Version_VersionString(),
            "numpy": np.__version__,
            "medicalSpatialEngine": "0.1.0",
        },
        "grid": {
            "dimensionsXYZ": [nx, ny, nz],
            "spacingMm": list(spacing_mm),
            "originLPS": list(origin_lps),
            "voxelToWorldLPS": _mat_to_list(mat_lps),
            "voxelToWorldRAS": _mat_to_list(mat_ras),
            "spatialUnit": "mm",
        },
        "volume": {
            "relativeNiftiPath": "ct.nii.gz",
            "fileName": "ct.nii.gz",
            "dtype": "int16",
            "niftiSha256": _sha256_bytes(ct_nii_bytes),
            "niftiByteLength": len(ct_nii_bytes),
        },
        "segments": exported_segments,
        "expectedOverlaps": seg_manifest["overlaps"],
        "verificationVariants": {
            "orientationFlippedVolume": {
                "relativeNiftiPath": "variants/ct_flipped_x.nii.gz",
                "description": "X-axis flipped storage volume with compensated affine (qfac=-1, left-handed LPS) mapping voxel (nx-1-x, y, z) to identical LPS world mm.",
                "niftiSha256": _sha256_bytes(ct_flipped_bytes),
                "niftiByteLength": len(ct_flipped_bytes),
            },
            "orientationFlippedMaskMismatch": {
                "relativeNiftiPath": "variants/mask_flipped_x_mismatch.nii.gz",
                "sourceSegmentLabel": first_nonempty_label,
                "description": "Same 512x512x141 shape as ct.nii.gz but X-flipped affine -> must fail with SPATIAL_MISMATCH (SAME_SHAPE_SPATIAL_MISMATCH).",
                "niftiSha256": _sha256_bytes(mask_flipped_bytes),
                "niftiByteLength": len(mask_flipped_bytes),
            },
            "conflictingQformSformVolume": {
                "relativeNiftiPath": "variants/ct_conflicting_qform_sform.nii.gz",
                "description": "qform_code=1 and sform_code=1 with srow_x[3] shifted by +5.0 mm -> must fail with SPATIAL_MISMATCH (QFORM_SFORM_CONFLICT).",
                "expectedCornerDeltaMm": 5.0,
                "niftiSha256": _sha256_bytes(conflict_bytes),
                "niftiByteLength": len(conflict_bytes),
            },
        },
    }
    _atomic_write_json(out_root / "conversion-manifest.json", manifest)
    return manifest
