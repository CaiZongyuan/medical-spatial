"""Authorized medical data export engine for MS-52 (SP-02.e).

Implements Medical Spatial plan §5.4, §8, §10.2, §13 & Decisions D04, D10, T2:
1. `export.nifti`: Per-object binary NIfTI-1/NIfTI-2 masks (.nii.gz or .nii) preserving
   arbitrary segment overlaps, sparse slices, empty objects, RAS<->LPS affine calibration
   (sform + orthogonal qform, or explicit sform-only on sheared grids), and rich JSON
   label/provenance/approval manifest. Self-verified with both pure-Python NIfTI parser
   and SimpleITK.ReadImage (XOR == 0).
2. `export.seg`: Verified multi-frame DICOM BINARY SEG subset (SOP Class 1.2.840.10008.5.1.4.1.1.66.4,
   Explicit VR Little Endian 1.2.840.10008.1.2.1, BitsAllocated=1) referencing source DICOM CT
   UIDs/geometry, preserving overlaps, sparse slices, coded entries, CIELab display colors,
   and empty-object semantics. Rejects non-DICOM sources or sheared/non-orthogonal grids
   before staging/publishing. Self-verified with pydicom.dcmread (XOR == 0).
3. `export.mesh`: Formal VTP surface export (.vtp + spatial/algorithm/simplification/provenance
   manifest JSON), embedding standardized VTK FieldData metadata (zero host path leaks),
   verifying exact LPS bounds/topology/non-degeneracy via vtkXMLPolyDataReader, and
   measuring exact simplification deviation (0.0 mm when unsimplified, vtkCellLocator
   vertex-to-raw-surface error when smoothed or decimated).
"""

from __future__ import annotations

import datetime
import gzip
import hashlib
import io
import json
import math
import mmap
import os
import pathlib
import re
import struct
from collections.abc import Callable
from typing import Any

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    DEFAULT_TOLERANCE_SEG_IPP_MM,
    SEG_SOP_CLASS_UID,
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    _round_list,
    _sha256_bytes,
    sanitize_public_text,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    SCHEMA_VERSION,
    GeometryValidationError,
    apply_affine_4x4,
    check_schema_version,
    validate_regular_grid,
)
from .mask_codec import (
    MaskCodecError,
    compute_empty_logical_mask_sha256,
    validate_mask_checkpoint_manifest,
)
from .nifti_io import (
    QFORM_SFORM_CORNER_TOLERANCE_MM,
    RAS_TO_LPS_4X4,
    NiftiIoError,
    inspect_nifti_header,
)
from .spatial_compute import (
    SpatialComputeError,
    _decompress_and_verify_chunk,
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)
from .surface import (
    _count_degenerate_triangles,
    _extract_triangles_from_polydata,
    _write_vtp_atomic,
)

CT_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.2"
EXPLICIT_VR_LITTLE_ENDIAN_UID = "1.2.840.10008.1.2.1"
MEDICAL_SPATIAL_IMPL_CLASS_UID = "2.25.27182818284590452353602874713526"
MEDICAL_SPATIAL_IMPL_VERSION_NAME = "MEDSPATIAL_010"

ORTHOGONALITY_DOT_TOLERANCE = 1e-4
BOUNDS_VERIFICATION_TOLERANCE_MM = 1e-4

EXPORT_NIFTI_FORMAT_ID = "nifti-per-object-v1"
EXPORT_SEG_FORMAT_ID = "dicom-binary-seg-v1"
EXPORT_MESH_FORMAT_ID = "vtk-formal-surface-v1"

EXPORT_NIFTI_GZ_MEDIA_TYPE = "application/gzip"
EXPORT_NIFTI_RAW_MEDIA_TYPE = "application/octet-stream"
EXPORT_DICOM_SEG_MEDIA_TYPE = "application/dicom"
EXPORT_MANIFEST_JSON_MEDIA_TYPE = "application/json"
SURFACE_VTP_MEDIA_TYPE = "application/vnd.vtk.vtp+xml"

DEFAULT_DISPLAY_PALETTE_RGB: tuple[tuple[int, int, int], ...] = (
    (220, 96, 72),
    (78, 172, 114),
    (74, 144, 226),
    (232, 182, 62),
    (186, 104, 200),
    (64, 196, 184),
    (240, 128, 168),
    (152, 196, 84),
)

DEFAULT_DICOM_CATEGORY: dict[str, str] = {
    "codeValue": "123037004",
    "codingSchemeDesignator": "SCT",
    "codeMeaning": "Anatomical Structure",
}
DEFAULT_DICOM_PROPERTY_TYPE: dict[str, str] = {
    "codeValue": "85756007",
    "codingSchemeDesignator": "SCT",
    "codeMeaning": "Tissue",
}


class ExportIoError(Exception):
    """Structured path-redacted error for export operations."""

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
            f"Export operation failed with {code}.",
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


def _slugify_segment(label: str, fallback: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")
    if len(slug) > 40:
        slug = slug[:40].rstrip("-")
    return slug or fallback


def _resolve_path_guarded(
    raw_path: str,
    *,
    allowed_root: str | None,
    label: str,
) -> pathlib.Path:
    try:
        return _resolve_authorized_path(
            raw_path,
            allowed_root=allowed_root,
            label=label,
        )
    except DicomDecodeError as exc:
        raise ExportIoError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _check_cancelled(
    is_cancelled: Callable[[], bool] | None,
    output_dir: pathlib.Path | None,
    context: str,
) -> None:
    if is_cancelled is not None and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise ExportIoError(
            "CANCELLED",
            f"Export operation was cancelled during {context}.",
            details={"reason": "CANCELLED_BY_REQUEST", "phase": context},
            retryable=False,
        )


def _decode_full_segment_mask_zyx(
    *,
    manifest: dict[str, Any],
    checkpoint_path: pathlib.Path | None,
    segment_id: str,
    nx: int,
    ny: int,
    nz: int,
    expected_voxel_count: int | None = None,
    is_cancelled: Callable[[], bool] | None = None,
    output_dir: pathlib.Path | None = None,
) -> tuple[np.ndarray, list[int]]:
    """Decode a verified D05 checkpoint into a full-grid C-contiguous [z, y, x] uint8 {0, 1} mask."""
    _check_cancelled(is_cancelled, output_dir, f"decode:{segment_id}")

    full_mask = np.zeros((nz, ny, nx), dtype=np.uint8, order="C")
    if manifest.get("empty") is True:
        try:
            validate_mask_checkpoint_manifest(manifest, 0)
        except MaskCodecError as exc:
            raise ExportIoError(
                exc.code,
                exc.message,
                details={**(exc.details or {}), "segmentId": segment_id},
            ) from exc

        expected_empty_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        if manifest.get("logicalMaskSha256") != expected_empty_sha:
            raise ExportIoError(
                "CORRUPT_ASSET",
                f"Empty segment '{segment_id}' logicalMaskSha256 does not match canonical empty digest.",
                details={"reason": "LOGICAL_DIGEST_MISMATCH", "segmentId": segment_id},
            )
        if expected_voxel_count is not None and expected_voxel_count != 0:
            raise ExportIoError(
                "CORRUPT_ASSET",
                f"Empty segment '{segment_id}' expected voxelCount={expected_voxel_count} != 0.",
                details={"reason": "VOXEL_COUNT_MISMATCH", "segmentId": segment_id},
            )
        return full_mask, []

    if checkpoint_path is None or not checkpoint_path.is_file():
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"Checkpoint payload file for segment '{segment_id}' is missing.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD", "segmentId": segment_id},
        )

    file_size = checkpoint_path.stat().st_size
    if file_size == 0:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"Non-empty segment '{segment_id}' has a 0-byte checkpoint payload file.",
            details={"reason": "TRUNCATED_PAYLOAD", "segmentId": segment_id},
        )

    try:
        info = validate_mask_checkpoint_manifest(manifest, file_size)
    except MaskCodecError as exc:
        raise ExportIoError(
            exc.code,
            exc.message,
            details={**(exc.details or {}), "segmentId": segment_id},
        ) from exc

    bbox = info["bbox"]
    assert bbox is not None
    x0, x1, y0, y1, z0, z1 = [int(v) for v in bbox]
    lx = int(info["lx"])
    ly = int(info["ly"])
    lz = int(info["lz"])
    if x0 < 0 or y0 < 0 or z0 < 0 or x1 > nx or y1 > ny or z1 > nz:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' checkpoint bbox exceeds RegularGrid bounds.",
            details={"reason": "BBOX_OUT_OF_BOUNDS", "segmentId": segment_id},
        )

    row_stride_bytes = int(info["row_stride_bytes"])
    codec = str(info["codec"])
    chunks: list[dict[str, Any]] = info["chunks"]
    zstd_decompressor = zstd.ZstdDecompressor() if codec == "zstd" else None

    valid_tail_bits = lx % 8
    tail_invalid_mask = (
        np.uint8((~((1 << valid_tail_bits) - 1)) & 0xFF)
        if valid_tail_bits != 0
        else np.uint8(0)
    )

    total_voxels = 0
    with checkpoint_path.open("rb") as fh:
        with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            for ch in chunks:
                _check_cancelled(is_cancelled, output_dir, f"decode-chunk:{segment_id}")
                byte_off = int(ch["byteOffset"])
                comp_len = int(ch["compressedByteLength"])
                comp_bytes = mm[byte_off : byte_off + comp_len]
                try:
                    raw = _decompress_and_verify_chunk(
                        comp_bytes,
                        ch,
                        codec=codec,
                        zstd_decompressor=zstd_decompressor,
                        segment_id=segment_id,
                    )
                except SpatialComputeError as exc:
                    raise ExportIoError(
                        exc.code,
                        exc.message,
                        details=exc.details,
                    ) from exc

                lz_s = int(ch["localZStart"])
                lz_e = int(ch["localZEnd"])
                ch_depth = lz_e - lz_s
                ch_z0 = z0 + lz_s
                if lz_s < 0 or lz_e > lz or ch_depth <= 0:
                    raise ExportIoError(
                        "CORRUPT_ASSET",
                        f"Chunk Z range exceeds checkpoint bounding box for segment '{segment_id}'.",
                        details={"reason": "CHUNK_OUT_OF_BBOX", "segmentId": segment_id},
                    )
                expected_uncomp = ch_depth * ly * row_stride_bytes
                if len(raw) != expected_uncomp:
                    raise ExportIoError(
                        "CORRUPT_ASSET",
                        f"Decompressed chunk length mismatch for segment '{segment_id}'.",
                        details={"reason": "CHUNK_LENGTH_MISMATCH", "segmentId": segment_id},
                    )
                packed = np.frombuffer(raw, dtype=np.uint8).reshape(
                    (ch_depth, ly, row_stride_bytes)
                )
                if valid_tail_bits != 0:
                    if np.any(packed[:, :, -1] & tail_invalid_mask):
                        raise ExportIoError(
                            "CORRUPT_ASSET",
                            f"Non-zero trailing row padding bits detected in segment '{segment_id}'.",
                            details={"reason": "NON_ZERO_ROW_PADDING", "segmentId": segment_id},
                        )
                unpacked = np.unpackbits(packed, axis=2, count=lx, bitorder="little")
                full_mask[ch_z0 : ch_z0 + ch_depth, y0:y1, x0:x1] = unpacked
                total_voxels += int(np.count_nonzero(unpacked))

    if expected_voxel_count is not None and total_voxels != expected_voxel_count:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"Decoded voxel count ({total_voxels}) for segment '{segment_id}' does not match pinned metadata ({expected_voxel_count}).",
            details={
                "reason": "VOXEL_COUNT_MISMATCH",
                "segmentId": segment_id,
                "expectedVoxelCount": expected_voxel_count,
                "actualVoxelCount": total_voxels,
            },
        )

    non_empty_slices = [int(z) for z in range(nz) if np.any(full_mask[z])]
    return full_mask, non_empty_slices


# --- NIfTI-1 & NIfTI-2 Exact Binary Writer & Independent Verification ---


def _rotation_matrix_to_nifti_quaternion(
    rot: np.ndarray,
) -> tuple[float, float, float]:
    """Convert a proper 3x3 rotation matrix (det == +1) to NIfTI (quatern_b, quatern_c, quatern_d) with a >= 0."""
    r00, r01, r02 = float(rot[0, 0]), float(rot[0, 1]), float(rot[0, 2])
    r10, r11, r12 = float(rot[1, 0]), float(rot[1, 1]), float(rot[1, 2])
    r20, r21, r22 = float(rot[2, 0]), float(rot[2, 1]), float(rot[2, 2])

    trace = r00 + r11 + r22
    if trace > 0.0:
        s = 2.0 * math.sqrt(max(0.0, trace + 1.0))
        a = 0.25 * s
        b = (r21 - r12) / s
        c = (r02 - r20) / s
        d = (r10 - r01) / s
    elif r00 >= r11 and r00 >= r22:
        s = 2.0 * math.sqrt(max(0.0, 1.0 + r00 - r11 - r22))
        a = (r21 - r12) / s
        b = 0.25 * s
        c = (r01 + r10) / s
        d = (r02 + r20) / s
    elif r11 >= r22:
        s = 2.0 * math.sqrt(max(0.0, 1.0 + r11 - r00 - r22))
        a = (r02 - r20) / s
        b = (r01 + r10) / s
        c = 0.25 * s
        d = (r12 + r21) / s
    else:
        s = 2.0 * math.sqrt(max(0.0, 1.0 + r22 - r00 - r11))
        a = (r10 - r01) / s
        b = (r02 + r20) / s
        c = (r12 + r21) / s
        d = 0.25 * s

    norm = math.sqrt(a * a + b * b + c * c + d * d)
    if norm > 0.0:
        a, b, c, d = a / norm, b / norm, c / norm, d / norm
    if a < 0.0:
        b, c, d = -b, -c, -d
    return _norm_zero(b), _norm_zero(c), _norm_zero(d)


def _decompose_ras_affine_for_nifti(
    affine_ras: np.ndarray,
) -> dict[str, Any]:
    """Extract spacing, orthogonality/shear status, qfac, and quaternion for NIfTI qform & sform."""
    lin = affine_ras[:3, :3].astype(np.float64)
    c0, c1, c2 = lin[:, 0], lin[:, 1], lin[:, 2]
    sx = float(np.linalg.norm(c0))
    sy = float(np.linalg.norm(c1))
    sz = float(np.linalg.norm(c2))
    if sx <= AFFINE_SINGULARITY_EPSILON or sy <= AFFINE_SINGULARITY_EPSILON or sz <= AFFINE_SINGULARITY_EPSILON:
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            "Grid affine has degenerate spacing and cannot be exported to NIfTI.",
            details={"reason": "DEGENERATE_SPACING"},
        )

    u0, u1, u2 = c0 / sx, c1 / sy, c2 / sz
    max_ortho_dot = max(
        abs(float(np.dot(u0, u1))),
        abs(float(np.dot(u0, u2))),
        abs(float(np.dot(u1, u2))),
    )
    has_shear = max_ortho_dot > ORTHOGONALITY_DOT_TOLERANCE

    qfac = 1
    qform_code = 0
    qb = qc = qd = 0.0
    if not has_shear:
        rot = np.column_stack([u0, u1, u2])
        if float(np.linalg.det(rot)) < 0.0:
            qfac = -1
            rot[:, 2] = -rot[:, 2]
        qb, qc, qd = _rotation_matrix_to_nifti_quaternion(rot)
        qform_code = 1

    qoffset = [
        _norm_zero(float(affine_ras[0, 3])),
        _norm_zero(float(affine_ras[1, 3])),
        _norm_zero(float(affine_ras[2, 3])),
    ]
    return {
        "spacingMm": [_norm_zero(sx), _norm_zero(sy), _norm_zero(sz)],
        "hasShear": has_shear,
        "maxOrthogonalityDot": max_ortho_dot,
        "qfac": qfac,
        "qformCode": qform_code,
        "sformCode": 1,
        "qformOmittedDueToShear": has_shear,
        "quatern": (qb, qc, qd),
        "qoffset": tuple(qoffset),
    }


def _encode_nifti_bytes(
    mask_zyx: np.ndarray,
    affine_ras: np.ndarray,
    *,
    nifti_version: str,
    compression: str,
    descrip_text: str,
) -> tuple[bytes, dict[str, Any]]:
    """Serialize a 3D [z, y, x] uint8 {0, 1} array into exact NIfTI-1 or NIfTI-2 bytes."""
    nz, ny, nx = [int(v) for v in mask_zyx.shape]
    decomp = _decompose_ras_affine_for_nifti(affine_ras)
    sx, sy, sz = decomp["spacingMm"]
    qfac = float(decomp["qfac"])
    qform_code = int(decomp["qformCode"])
    sform_code = int(decomp["sformCode"])
    qb, qc, qd = decomp["quatern"]
    qx, qy, qz = decomp["qoffset"]

    safe_desc = sanitize_public_text(descrip_text, "Medical Spatial Export")
    desc_bytes = safe_desc.encode("ascii", errors="replace")[:80]

    # In NIfTI, voxel layout is x-fastest (Fortran order on [x, y, z]), which is identical
    # to C-contiguous [z, y, x] flat byte order: offset = x + nx * (y + ny * z).
    voxel_bytes = np.ascontiguousarray(mask_zyx, dtype=np.uint8).tobytes(order="C")

    if nifti_version == "nifti-1":
        hdr = bytearray(352)  # 348B header + 4B zero extension bytes
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
        struct.pack_into("<2h", hdr, 70, 2, 8)  # datatype=DT_UINT8 (2), bitpix=8
        struct.pack_into("<8f", hdr, 76, qfac, sx, sy, sz, 0.0, 0.0, 0.0, 0.0)
        struct.pack_into("<3f", hdr, 108, 352.0, 1.0, 0.0)  # vox_offset, scl_slope, scl_inter
        struct.pack_into("B", hdr, 123, 2)  # xyzt_units = NIFTI_UNITS_MM (2)
        hdr[148 : 148 + len(desc_bytes)] = desc_bytes
        struct.pack_into("<2h", hdr, 252, qform_code, sform_code)
        struct.pack_into("<6f", hdr, 256, qb, qc, qd, qx, qy, qz)
        struct.pack_into("<4f", hdr, 280, *[float(v) for v in affine_ras[0, :]])
        struct.pack_into("<4f", hdr, 296, *[float(v) for v in affine_ras[1, :]])
        struct.pack_into("<4f", hdr, 312, *[float(v) for v in affine_ras[2, :]])
        hdr[344:348] = b"n+1\x00"
        raw_nii = bytes(hdr) + voxel_bytes
    elif nifti_version == "nifti-2":
        hdr = bytearray(544)  # 540B header + 4B zero extension bytes
        struct.pack_into("<i", hdr, 0, 540)
        hdr[4:12] = b"n+2\x00\r\n\x1a\n"
        struct.pack_into("<2h", hdr, 12, 2, 8)  # datatype=DT_UINT8 (2), bitpix=8
        struct.pack_into("<8q", hdr, 16, 3, nx, ny, nz, 1, 1, 1, 1)
        struct.pack_into("<8d", hdr, 104, qfac, sx, sy, sz, 0.0, 0.0, 0.0, 0.0)
        struct.pack_into("<q", hdr, 168, 544)  # vox_offset
        struct.pack_into("<2d", hdr, 176, 1.0, 0.0)  # scl_slope, scl_inter
        hdr[240 : 240 + len(desc_bytes)] = desc_bytes
        struct.pack_into("<2i", hdr, 344, qform_code, sform_code)
        struct.pack_into("<6d", hdr, 352, qb, qc, qd, qx, qy, qz)
        struct.pack_into("<4d", hdr, 400, *[float(v) for v in affine_ras[0, :]])
        struct.pack_into("<4d", hdr, 432, *[float(v) for v in affine_ras[1, :]])
        struct.pack_into("<4d", hdr, 464, *[float(v) for v in affine_ras[2, :]])
        struct.pack_into("<i", hdr, 500, 2)  # xyzt_units = NIFTI_UNITS_MM (2)
        raw_nii = bytes(hdr) + voxel_bytes
    else:
        raise ExportIoError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported NIfTI version '{nifti_version}'.",
            details={"niftiVersion": nifti_version},
        )

    if compression == "gzip":
        buf = io.BytesIO()
        with gzip.GzipFile(filename="", mode="wb", fileobj=buf, compresslevel=6, mtime=0) as gz:
            gz.write(raw_nii)
        return buf.getvalue(), decomp
    if compression == "none":
        return raw_nii, decomp
    raise ExportIoError(
        "UNSUPPORTED_FORMAT",
        f"Unsupported NIfTI compression mode '{compression}'.",
        details={"compression": compression},
    )


def _verify_staged_nifti_file(
    file_path: pathlib.Path,
    *,
    expected_mask_zyx: np.ndarray,
    expected_grid: dict[str, Any],
    allowed_root: str | None,
    has_shear: bool,
    nifti_version: str,
) -> float:
    """Independently verify staged NIfTI via pure-Python parser (+ SimpleITK.ReadImage for NIfTI-1) with XOR == 0."""
    try:
        inspected = inspect_nifti_header(
            file_path,
            reference_grid=expected_grid,
            allowed_input_root=allowed_root,
        )
    except NiftiIoError as exc:
        raise ExportIoError(
            "WORKER_FAILED",
            f"Staged NIfTI failed independent header verification: {exc.message}",
            details={"reason": "NIFTI_VERIFY_HEADER_FAILED", "inner": exc.to_error_dict()},
        ) from exc

    if not inspected.get("valid"):
        raise ExportIoError(
            "WORKER_FAILED",
            "Staged NIfTI header verification returned valid=False.",
            details={
                "reason": "NIFTI_VERIFY_INVALID",
                "diagnostic": inspected.get("diagnostic"),
            },
        )

    corner_delta = float(inspected.get("gridAlignmentMaxCornerDeltaMm") or 0.0)
    if corner_delta > QFORM_SFORM_CORNER_TOLERANCE_MM:
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            f"Staged NIfTI grid alignment corner delta {corner_delta:.6f} mm exceeds tolerance.",
            details={"reason": "NIFTI_GRID_VERIFY_FAILED", "cornerDeltaMm": corner_delta},
        )

    # Pure-Python voxel payload XOR == 0 verification (covers both NIfTI-1 and NIfTI-2)
    raw_disk = file_path.read_bytes()
    decompressed = (
        gzip.decompress(raw_disk)
        if len(raw_disk) >= 2 and raw_disk[0] == 0x1F and raw_disk[1] == 0x8B
        else raw_disk
    )
    vox_offset = int(inspected["calibration"]["voxOffset"])
    nz, ny, nx = expected_mask_zyx.shape
    raw_arr = np.frombuffer(
        decompressed, dtype=np.uint8, count=nx * ny * nz, offset=vox_offset
    ).reshape((nz, ny, nx))
    raw_xor = int(np.count_nonzero((raw_arr > 0) != (expected_mask_zyx > 0)))
    if raw_xor != 0:
        raise ExportIoError(
            "WORKER_FAILED",
            f"Pure-Python NIfTI readback XOR mismatch ({raw_xor} voxels differ).",
            details={"reason": "NIFTI_RAW_XOR_NON_ZERO", "xorVoxels": raw_xor},
        )

    # Independent SimpleITK readback verification for orthogonal NIfTI-1
    # (ITK NiftiImageIO supports NIfTI-1 and requires orthonormal direction cosines;
    # sheared NIfTI-1 and NIfTI-2 are verified above via inspect_nifti_header + exact XOR == 0).
    if nifti_version == "nifti-1" and not has_shear:
        import SimpleITK as sitk

        sitk_img = sitk.ReadImage(str(file_path))
        sitk_arr = sitk.GetArrayFromImage(sitk_img)
        if sitk_arr.shape != expected_mask_zyx.shape:
            raise ExportIoError(
                "WORKER_FAILED",
                f"SimpleITK readback shape {list(sitk_arr.shape)} != expected {list(expected_mask_zyx.shape)}.",
                details={"reason": "SITK_SHAPE_MISMATCH"},
            )
        xor_voxels = int(np.count_nonzero((sitk_arr > 0) != (expected_mask_zyx > 0)))
        if xor_voxels != 0:
            raise ExportIoError(
                "WORKER_FAILED",
                f"SimpleITK readback XOR mismatch ({xor_voxels} voxels differ).",
                details={"reason": "SITK_XOR_NON_ZERO", "xorVoxels": xor_voxels},
            )
        # SimpleITK exposes LPS origin, spacing, and 3x3 direction directly.
        v2w = np.array(expected_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
        sitk_origin = np.array(sitk_img.GetOrigin(), dtype=np.float64)
        sitk_spacing = np.array(sitk_img.GetSpacing(), dtype=np.float64)
        sitk_dir = np.array(sitk_img.GetDirection(), dtype=np.float64).reshape((3, 3))
        sitk_v2w = np.eye(4, dtype=np.float64)
        sitk_v2w[:3, :3] = sitk_dir @ np.diag(sitk_spacing)
        sitk_v2w[:3, 3] = sitk_origin
        max_sitk_corner = 0.0
        for cx in (0, max(1, nx - 1)):
            for cy in (0, max(1, ny - 1)):
                for cz in (0, max(1, nz - 1)):
                    p1 = np.array(apply_affine_4x4(v2w, [float(cx), float(cy), float(cz)]))
                    p2 = np.array(apply_affine_4x4(sitk_v2w, [float(cx), float(cy), float(cz)]))
                    max_sitk_corner = max(max_sitk_corner, float(np.linalg.norm(p1 - p2)))
        if max_sitk_corner > QFORM_SFORM_CORNER_TOLERANCE_MM:
            raise ExportIoError(
                "SPATIAL_MISMATCH",
                f"SimpleITK readback LPS affine corner delta {max_sitk_corner:.6f} mm exceeds tolerance.",
                details={"reason": "SITK_AFFINE_MISMATCH", "cornerDeltaMm": max_sitk_corner},
            )
        corner_delta = max(corner_delta, max_sitk_corner)

    return _norm_zero(round(corner_delta, 8))


def export_nifti_segmentation(
    payload: dict[str, Any],
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Export pinned segmentation segments as per-object NIfTI masks + JSON label manifest."""
    if not isinstance(payload, dict):
        raise ExportIoError("INVALID_ARGUMENT", "export.nifti payload must be a JSON object.")
    try:
        check_schema_version(payload)
        grid = validate_regular_grid(payload.get("grid"))
    except GeometryValidationError as exc:
        raise ExportIoError(exc.code, exc.message, details=exc.details) from exc

    export_id = str(payload.get("exportId") or "").strip()
    if not export_id:
        raise ExportIoError("INVALID_ARGUMENT", "exportId must be a non-empty string.")
    compression = str(payload.get("compression") or "gzip").strip()
    nifti_version = str(payload.get("niftiVersion") or "nifti-1").strip()
    raw_segments = payload.get("segments")
    if not isinstance(raw_segments, list) or len(raw_segments) == 0:
        raise ExportIoError("INVALID_ARGUMENT", "export.nifti requires at least one segment.")

    allowed_in = payload.get("allowedInputRoot")
    allowed_out = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_guarded(
        str(payload.get("outputDir") or ""),
        allowed_root=allowed_out,
        label="outputDir",
    )
    output_dir.mkdir(parents=True, exist_ok=True)

    nx, ny, nz = [int(v) for v in grid["dimensionsXYZ"]]
    voxels_per_volume = nx * ny * nz

    # Pre-allocation memory budget check BEFORE allocating 3D buffers!
    budget_bytes, reserved_bytes, available_heavy, _ = resolve_worker_memory_budget(
        payload.get("limits")
    )
    # Peak working set per segment: 1x full uint8 mask + 1x raw NIfTI serialization + 1x SimpleITK verify copy
    estimated_bytes = max(262_144, voxels_per_volume * 3 + 262_144)
    if estimated_bytes > available_heavy:
        raise ExportIoError(
            "LIMIT_EXCEEDED",
            f"export.nifti estimated {estimated_bytes} bytes exceeds available heavy worker budget of {available_heavy} bytes.",
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": estimated_bytes,
                "budgetBytes": budget_bytes,
                "reservedInteractiveBytes": reserved_bytes,
                "availableHeavyBytes": available_heavy,
                "dimensionsXYZ": [nx, ny, nz],
                "segmentCount": len(raw_segments),
            },
            suggestions=[
                "Export fewer segments or increase MS_WORKER_MAX_MEMORY_BYTES.",
            ],
        )

    v2w_lps = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(v2w_lps[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            "Segmentation grid affine is singular and cannot be exported.",
            details={"reason": "SINGULAR_AFFINE"},
        )
    v2w_ras = RAS_TO_LPS_4X4 @ v2w_lps

    ext = ".nii.gz" if compression == "gzip" else ".nii"
    media_type = (
        EXPORT_NIFTI_GZ_MEDIA_TYPE
        if compression == "gzip"
        else EXPORT_NIFTI_RAW_MEDIA_TYPE
    )

    exported_segments: list[dict[str, Any]] = []
    staged_files: list[dict[str, Any]] = []
    used_file_names: set[str] = set()
    spatial_summary: dict[str, Any] | None = None

    try:
        for idx, seg in enumerate(raw_segments):
            _check_cancelled(is_cancelled, output_dir, f"export-nifti-segment-{idx}")
            seg_id = str(seg["segmentId"])
            seg_num = int(seg["segmentNumber"])
            label = sanitize_public_text(str(seg["label"]), f"Segment_{seg_num}")
            ckpt_manifest = seg["checkpointManifest"]
            raw_ckpt_path = seg.get("checkpointPayloadPath")
            ckpt_path = (
                _resolve_path_guarded(
                    str(raw_ckpt_path),
                    allowed_root=allowed_in,
                    label=f"segments[{idx}].checkpointPayloadPath",
                )
                if raw_ckpt_path
                else None
            )

            if emit_progress is not None:
                pct = int(10 + (75 * idx) / max(1, len(raw_segments)))
                emit_progress(pct, "encoding", f"Exporting NIfTI mask for {seg_id}.")

            mask_zyx, non_empty_slices = _decode_full_segment_mask_zyx(
                manifest=ckpt_manifest,
                checkpoint_path=ckpt_path,
                segment_id=seg_id,
                nx=nx,
                ny=ny,
                nz=nz,
                expected_voxel_count=int(seg["voxelCount"]),
                is_cancelled=is_cancelled,
                output_dir=output_dir,
            )

            slug = _slugify_segment(label, f"seg-{seg_num}")
            base_name = f"seg-{seg_num:03d}-{slug}"
            file_name = f"{base_name}{ext}"
            suffix = 2
            while file_name in used_file_names:
                file_name = f"{base_name}-{suffix}{ext}"
                suffix += 1
            used_file_names.add(file_name)

            descrip = f"MedicalSpatial {export_id} {seg_id} {label}"
            nii_bytes, decomp = _encode_nifti_bytes(
                mask_zyx,
                v2w_ras,
                nifti_version=nifti_version,
                compression=compression,
                descrip_text=descrip,
            )

            if spatial_summary is None:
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
                    "voxelToWorld": [_norm_zero(float(v)) for v in v2w_lps.reshape(16)],
                    "voxelToWorldRas": [_norm_zero(float(v)) for v in v2w_ras.reshape(16)],
                    "spacingMm": decomp["spacingMm"],
                    "hasShear": bool(decomp["hasShear"]),
                    "qformCode": int(decomp["qformCode"]),
                    "sformCode": int(decomp["sformCode"]),
                    "qformOmittedDueToShear": bool(decomp["qformOmittedDueToShear"]),
                }

            target_path = output_dir / file_name
            file_sha = _atomic_write_bytes(target_path, nii_bytes)
            file_len = len(nii_bytes)

            # Independent readback verification before publishing
            verified_corner_delta = _verify_staged_nifti_file(
                target_path,
                expected_mask_zyx=mask_zyx,
                expected_grid=grid,
                allowed_root=str(output_dir),
                has_shear=bool(decomp["hasShear"]),
                nifti_version=nifti_version,
            )

            entry: dict[str, Any] = {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": label,
                "fileName": file_name,
                "sha256": file_sha,
                "byteLength": file_len,
                "compression": compression,
                "niftiVersion": nifti_version,
                "dtype": "uint8",
                "empty": int(seg["voxelCount"]) == 0,
                "voxelCount": int(seg["voxelCount"]),
                "volumeMm3": float(seg["volumeMm3"]),
                "volumeMl": float(seg["volumeMl"]),
                "bboxIjk": seg.get("bboxIjk"),
                "nonEmptySliceCount": len(non_empty_slices),
                "nonEmptySlices": non_empty_slices,
                "logicalMaskSha256": str(seg["logicalMaskSha256"]),
                "objectDigestSha256": str(seg["objectDigestSha256"]),
                "verifiedXorVoxels": 0,
                "verifiedCornerMaxDeltaMm": verified_corner_delta,
            }
            for opt_key in (
                "description",
                "colorRgb",
                "partitionGroup",
                "algorithmType",
                "algorithmName",
                "segmentedPropertyCategory",
                "segmentedPropertyType",
            ):
                if seg.get(opt_key) is not None:
                    entry[opt_key] = seg[opt_key]
            exported_segments.append(entry)

            staged_files.append(
                {
                    "fileName": file_name,
                    "role": "nifti-segment-mask",
                    "sha256": file_sha,
                    "byteLength": file_len,
                    "mediaType": media_type,
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                }
            )

        assert spatial_summary is not None
        manifest_doc = {
            "schemaVersion": SCHEMA_VERSION,
            "format": EXPORT_NIFTI_FORMAT_ID,
            "exportId": export_id,
            "nonClinicalNotice": str(payload["nonClinicalNotice"]),
            "sourceSegmentation": payload["sourceSegmentation"],
            "sourceVolume": payload["sourceVolume"],
            "approvalStatus": payload["approvalStatus"],
            "spatial": spatial_summary,
            "overlapPolicy": "allow-overlap",
            "segmentCount": len(exported_segments),
            "segments": exported_segments,
            "overlapSummary": payload.get("overlapSummary", []),
            "provenance": payload["provenance"],
        }

        manifest_file_name = "label-manifest.json"
        manifest_bytes = (
            json.dumps(manifest_doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        ).encode("utf-8")
        manifest_sha = _atomic_write_bytes(
            output_dir / manifest_file_name, manifest_bytes
        )
        manifest_len = len(manifest_bytes)
        staged_files.append(
            {
                "fileName": manifest_file_name,
                "role": "nifti-label-manifest",
                "sha256": manifest_sha,
                "byteLength": manifest_len,
                "mediaType": EXPORT_MANIFEST_JSON_MEDIA_TYPE,
            }
        )

        if emit_progress is not None:
            emit_progress(95, "verified", "All NIfTI masks and label manifest verified (XOR=0).")

        return {
            "schemaVersion": SCHEMA_VERSION,
            "status": "ok",
            "exportId": export_id,
            "spatial": spatial_summary,
            "manifestFileName": manifest_file_name,
            "manifestSha256": manifest_sha,
            "manifestByteLength": manifest_len,
            "manifest": manifest_doc,
            "stagedFiles": staged_files,
        }
    except Exception:
        cleanup_staging_temp_files(output_dir)
        raise


# --- Verified Multi-Frame DICOM BINARY SEG Export & Independent Verification ---


def _rgb_to_dicom_cielab_u16(rgb: tuple[int, int, int]) -> list[int]:
    """Convert 8-bit sRGB (0..255) to DICOM PS3.3 C.10.7.1.1 16-bit unsigned CIELab [L*, a*, b*]."""
    def _srgb_to_linear(c: float) -> float:
        c = max(0.0, min(1.0, c / 255.0))
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    r = _srgb_to_linear(rgb[0])
    g = _srgb_to_linear(rgb[1])
    b = _srgb_to_linear(rgb[2])

    # sRGB D65 -> XYZ
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = (0.2126729 * r + 0.7151522 * g + 0.0721750 * b) / 1.00000
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    def _f(t: float) -> float:
        return t ** (1.0 / 3.0) if t > 0.008856 else (7.787 * t + 16.0 / 116.0)

    fx, fy, fz = _f(x), _f(y), _f(z)
    l_star = max(0.0, min(100.0, 116.0 * fy - 16.0))
    a_star = max(-128.0, min(127.0, 500.0 * (fx - fy)))
    b_star = max(-128.0, min(127.0, 200.0 * (fy - fz)))

    l_u16 = int(round((l_star / 100.0) * 65535.0))
    a_u16 = int(round(((a_star + 128.0) / 255.0) * 65535.0))
    b_u16 = int(round(((b_star + 128.0) / 255.0) * 65535.0))
    return [
        max(0, min(65535, l_u16)),
        max(0, min(65535, a_u16)),
        max(0, min(65535, b_u16)),
    ]


def _make_deterministic_dicom_uid(seed: str) -> str:
    """Create a valid 2.25.<uint128> DICOM UID (<= 64 chars) deterministically."""
    digest = hashlib.sha256(seed.encode("utf-8")).digest()
    val = int.from_bytes(digest[:16], "big")
    uid = f"2.25.{val}"
    assert len(uid) <= 64
    return uid


def _make_coded_seq_item(entry: dict[str, Any]) -> Any:
    from pydicom.dataset import Dataset

    item = Dataset()
    item.CodeValue = str(entry["codeValue"])[:16]
    item.CodingSchemeDesignator = str(entry["codingSchemeDesignator"])[:16]
    item.CodeMeaning = str(entry["codeMeaning"])[:64]
    if entry.get("codingSchemeVersion"):
        item.CodingSchemeVersion = str(entry["codingSchemeVersion"])[:16]
    return item


def _format_ds_float(val: float) -> str:
    """Format finite float for DICOM DS VR (<= 16 characters)."""
    norm = _norm_zero(float(val))
    s = f"{norm:.10g}"
    if len(s) > 16:
        s = f"{norm:.8g}"
    return s


def export_dicom_seg(
    payload: dict[str, Any],
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Export a pinned segmentation revision as a verified multi-frame DICOM BINARY SEG."""
    if not isinstance(payload, dict):
        raise ExportIoError("INVALID_ARGUMENT", "export.seg payload must be a JSON object.")
    try:
        check_schema_version(payload)
    except GeometryValidationError as exc:
        raise ExportIoError(exc.code, exc.message, details=exc.details) from exc

    export_id = str(payload.get("exportId") or "").strip()
    if not export_id:
        raise ExportIoError("INVALID_ARGUMENT", "exportId must be a non-empty string.")

    target_ct = payload.get("targetCt")
    if not isinstance(target_ct, dict):
        raise ExportIoError(
            "UNSUPPORTED_FORMAT",
            "DICOM BINARY SEG export requires a DICOM CT target volume with study/series/slice UIDs.",
            details={"reason": "MISSING_DICOM_SOURCE_REFERENCE"},
            suggestions=["Export as NIfTI (export.nifti) for non-DICOM reference volumes."],
        )

    study_uid = str(target_ct.get("studyInstanceUid") or "").strip()
    ct_series_uid = str(target_ct.get("seriesInstanceUid") or "").strip()
    for_uid = str(target_ct.get("frameOfReferenceUid") or "").strip()
    if not (study_uid and ct_series_uid and for_uid):
        raise ExportIoError(
            "UNSUPPORTED_FORMAT",
            "Target CT lacks StudyInstanceUID, SeriesInstanceUID, or FrameOfReferenceUID.",
            details={"reason": "MISSING_DICOM_SOURCE_REFERENCE"},
        )

    try:
        grid = validate_regular_grid(target_ct.get("regularGrid"))
    except GeometryValidationError as exc:
        raise ExportIoError(exc.code, exc.message, details=exc.details) from exc

    nx, ny, nz = [int(v) for v in grid["dimensionsXYZ"]]
    v2w = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(v2w[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            "Target grid affine is singular and cannot be exported as DICOM SEG.",
            details={"reason": "SINGULAR_AFFINE"},
        )

    row_vec = v2w[:3, 0]
    col_vec = v2w[:3, 1]
    slice_vec = v2w[:3, 2]
    dx = float(np.linalg.norm(row_vec))
    dy = float(np.linalg.norm(col_vec))
    dz = float(np.linalg.norm(slice_vec))
    if (
        dx <= AFFINE_SINGULARITY_EPSILON
        or dy <= AFFINE_SINGULARITY_EPSILON
        or dz <= AFFINE_SINGULARITY_EPSILON
    ):
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            "Target grid has degenerate voxel spacing.",
            details={"reason": "DEGENERATE_SPACING"},
        )
    row_cos = row_vec / dx
    col_cos = col_vec / dy
    slice_cos = slice_vec / dz
    max_ortho_dot = max(
        abs(float(np.dot(row_cos, col_cos))),
        abs(float(np.dot(row_cos, slice_cos))),
        abs(float(np.dot(col_cos, slice_cos))),
    )
    if max_ortho_dot > ORTHOGONALITY_DOT_TOLERANCE:
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            f"Non-orthogonal / sheared grid (max axis dot={max_ortho_dot:.6f}) cannot preserve spatial fidelity in DICOM BINARY SEG.",
            details={
                "reason": "NON_ORTHOGONAL_GRID_UNSUPPORTED_FOR_DICOM_SEG",
                "maxOrthogonalityDot": max_ortho_dot,
                "tolerance": ORTHOGONALITY_DOT_TOLERANCE,
            },
            suggestions=[
                "Export to NIfTI (export.nifti) which preserves general affine sform transforms, or resample to an orthogonal grid first."
            ],
        )

    raw_slices = target_ct.get("slices")
    if not isinstance(raw_slices, list) or len(raw_slices) != nz:
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            f"Target CT slice geometry count ({len(raw_slices) if isinstance(raw_slices, list) else 0}) does not match grid depth nz={nz}.",
            details={"reason": "CT_SLICE_COUNT_MISMATCH"},
        )

    slices_by_z: dict[int, dict[str, Any]] = {}
    for sl in raw_slices:
        z_idx = int(sl["zIndex"])
        sop_uid = str(sl["sopInstanceUid"]).strip()
        ipp = [float(v) for v in sl["imagePositionPatient"]]
        if not sop_uid or len(ipp) != 3 or not all(math.isfinite(v) for v in ipp):
            raise ExportIoError(
                "UNSUPPORTED_FORMAT",
                f"Target CT slice z={z_idx} lacks valid SOPInstanceUID or ImagePositionPatient.",
                details={"reason": "INVALID_CT_SLICE_METADATA", "zIndex": z_idx},
            )
        expected_ipp = apply_affine_4x4(v2w, [0.0, 0.0, float(z_idx)])
        pos_err = float(np.linalg.norm(np.array(ipp) - np.array(expected_ipp)))
        if pos_err > DEFAULT_TOLERANCE_SEG_IPP_MM:
            raise ExportIoError(
                "SPATIAL_MISMATCH",
                f"Target CT slice z={z_idx} ImagePositionPatient disagrees with RegularGrid by {pos_err:.6f} mm.",
                details={
                    "reason": "CT_SLICE_IPP_GRID_MISMATCH",
                    "zIndex": z_idx,
                    "positionErrorMm": pos_err,
                },
            )
        slices_by_z[z_idx] = {"zIndex": z_idx, "sopInstanceUid": sop_uid, "ipp": ipp}

    if len(slices_by_z) != nz or any(z not in slices_by_z for z in range(nz)):
        raise ExportIoError(
            "SPATIAL_MISMATCH",
            "Target CT slices must cover every contiguous slice index 0..nz-1.",
            details={"reason": "INCOMPLETE_CT_SLICES"},
        )

    raw_segments = payload.get("segments")
    if not isinstance(raw_segments, list) or len(raw_segments) == 0:
        raise ExportIoError("INVALID_ARGUMENT", "export.seg requires at least one segment.")

    omit_empty_frames = bool(payload.get("omitEmptyFrames", True))
    allowed_in = payload.get("allowedInputRoot")
    allowed_out = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_guarded(
        str(payload.get("outputDir") or ""),
        allowed_root=allowed_out,
        label="outputDir",
    )
    output_dir.mkdir(parents=True, exist_ok=True)

    # Pre-allocation memory budget check BEFORE allocating 3D buffers!
    budget_bytes, reserved_bytes, available_heavy, _ = resolve_worker_memory_budget(
        payload.get("limits")
    )
    # Peak working set: 1 full uint8 mask (nx*ny*nz) + packed bit frames + readback verification frames
    max_possible_frames = sum(
        (
            int(seg["checkpointManifest"]["localDimsXYZ"][2])
            if (omit_empty_frames and not seg["checkpointManifest"].get("empty") and seg["checkpointManifest"].get("localDimsXYZ"))
            else (0 if (omit_empty_frames and seg["checkpointManifest"].get("empty")) else nz)
        )
        for seg in raw_segments
    )
    max_possible_frames = max(1, max_possible_frames)
    packed_bytes_est = (max_possible_frames * ny * nx + 7) // 8
    verify_frames_bytes_est = max_possible_frames * ny * nx
    estimated_bytes = max(
        262_144,
        nx * ny * nz + packed_bytes_est * 2 + verify_frames_bytes_est + 262_144,
    )
    if estimated_bytes > available_heavy:
        raise ExportIoError(
            "LIMIT_EXCEEDED",
            f"export.seg estimated {estimated_bytes} bytes exceeds available heavy worker budget of {available_heavy} bytes.",
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": estimated_bytes,
                "budgetBytes": budget_bytes,
                "reservedInteractiveBytes": reserved_bytes,
                "availableHeavyBytes": available_heavy,
                "dimensionsXYZ": [nx, ny, nz],
                "estimatedFrameCount": max_possible_frames,
            },
            suggestions=[
                "Export fewer segments or keep omitEmptyFrames=true, or raise MS_WORKER_MAX_MEMORY_BYTES.",
            ],
        )

    import pydicom
    from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
    from pydicom.sequence import Sequence
    from pydicom.uid import UID

    iop_list = [_norm_zero(float(v)) for v in [*row_cos.tolist(), *col_cos.tolist()]]
    pixel_spacing_yx = [_norm_zero(dy), _norm_zero(dx)]

    seg_series_uid = _make_deterministic_dicom_uid(f"ms-seg-series:{export_id}:{ct_series_uid}")
    seg_sop_uid = _make_deterministic_dicom_uid(f"ms-seg-sop:{export_id}:{ct_series_uid}")
    dim_org_uid = _make_deterministic_dicom_uid(f"ms-seg-dimorg:{export_id}")

    approval_status = payload.get("approvalStatus") or {}
    approval_tag = str(approval_status.get("status") or "unapproved-reference")
    raw_series_desc = payload.get("seriesDescription")
    if isinstance(raw_series_desc, str) and raw_series_desc.strip():
        series_desc = sanitize_public_text(raw_series_desc.strip(), "Medical Spatial SEG")[:64]
    else:
        series_desc = f"MedicalSpatial SEG [{approval_tag}] (Research Only)"[:64]

    now_utc = datetime.datetime.now(datetime.timezone.utc)
    dicom_date = now_utc.strftime("%Y%m%d")
    dicom_time = now_utc.strftime("%H%M%S")

    frame_planes: list[np.ndarray] = []
    frame_meta: list[tuple[int, int]] = []  # (exported_seg_num, z_idx)
    referenced_z_set: set[int] = set()
    exported_segments_meta: list[dict[str, Any]] = []
    source_masks_by_exported_num: dict[int, np.ndarray] = {}

    # Sort segments stably by (sourceSegmentNumber, segmentId) and assign sequential 1..K per DICOM C.8.20.2.2
    ordered_segments = sorted(
        raw_segments,
        key=lambda s: (int(s["segmentNumber"]), str(s["segmentId"])),
    )

    try:
        for idx, seg in enumerate(ordered_segments):
            _check_cancelled(is_cancelled, output_dir, f"export-seg-decode-{idx}")
            exported_seg_num = idx + 1
            seg_id = str(seg["segmentId"])
            src_seg_num = int(seg["segmentNumber"])
            label = sanitize_public_text(str(seg["label"]), f"Segment_{src_seg_num}")
            ckpt_manifest = seg["checkpointManifest"]
            raw_ckpt_path = seg.get("checkpointPayloadPath")
            ckpt_path = (
                _resolve_path_guarded(
                    str(raw_ckpt_path),
                    allowed_root=allowed_in,
                    label=f"segments[{idx}].checkpointPayloadPath",
                )
                if raw_ckpt_path
                else None
            )

            if emit_progress is not None:
                pct = int(10 + (45 * idx) / max(1, len(ordered_segments)))
                emit_progress(pct, "decoding", f"Decoding D05 mask for {seg_id}.")

            mask_zyx, non_empty_slices = _decode_full_segment_mask_zyx(
                manifest=ckpt_manifest,
                checkpoint_path=ckpt_path,
                segment_id=seg_id,
                nx=nx,
                ny=ny,
                nz=nz,
                expected_voxel_count=int(seg["voxelCount"]),
                is_cancelled=is_cancelled,
                output_dir=output_dir,
            )
            source_masks_by_exported_num[exported_seg_num] = mask_zyx

            z_list = non_empty_slices if omit_empty_frames else list(range(nz))
            for z_idx in z_list:
                frame_planes.append(mask_zyx[z_idx])
                frame_meta.append((exported_seg_num, z_idx))
                referenced_z_set.add(z_idx)

            raw_rgb = seg.get("colorRgb")
            if isinstance(raw_rgb, (list, tuple)) and len(raw_rgb) == 3:
                rgb_tuple = (int(raw_rgb[0]), int(raw_rgb[1]), int(raw_rgb[2]))
            else:
                rgb_tuple = DEFAULT_DISPLAY_PALETTE_RGB[idx % len(DEFAULT_DISPLAY_PALETTE_RGB)]
            cielab = _rgb_to_dicom_cielab_u16(rgb_tuple)

            raw_algo_type = str(seg.get("algorithmType") or "MANUAL").strip().upper()
            if raw_algo_type not in ("MANUAL", "SEMIAUTOMATIC", "AUTOMATIC"):
                raw_algo_type = "MANUAL"
            algo_name = (
                sanitize_public_text(str(seg.get("algorithmName") or ""), "MedicalSpatial")
                if seg.get("algorithmName")
                else ("MedicalSpatialCore" if raw_algo_type != "MANUAL" else None)
            )
            category_entry = seg.get("segmentedPropertyCategory") or DEFAULT_DICOM_CATEGORY
            prop_type_entry = seg.get("segmentedPropertyType") or DEFAULT_DICOM_PROPERTY_TYPE

            seg_entry: dict[str, Any] = {
                "segmentId": seg_id,
                "sourceSegmentNumber": src_seg_num,
                "exportedSegmentNumber": exported_seg_num,
                "label": label,
                "recommendedDisplayCIELab": cielab,
                "algorithmType": raw_algo_type,
                "segmentedPropertyCategory": category_entry,
                "segmentedPropertyType": prop_type_entry,
                "empty": int(seg["voxelCount"]) == 0,
                "voxelCount": int(seg["voxelCount"]),
                "volumeMm3": float(seg["volumeMm3"]),
                "volumeMl": float(seg["volumeMl"]),
                "bboxIjk": seg.get("bboxIjk"),
                "nonEmptySliceCount": len(non_empty_slices),
                "nonEmptySlices": non_empty_slices,
                "emittedFrameCount": len(z_list),
                "zeroFilledSliceCount": nz - len(z_list),
                "logicalMaskSha256": str(seg["logicalMaskSha256"]),
                "objectDigestSha256": str(seg["objectDigestSha256"]),
                "verifiedXorVoxels": 0,
            }
            if seg.get("description"):
                seg_entry["description"] = sanitize_public_text(str(seg["description"]), label)
            if seg.get("colorRgb") is not None:
                seg_entry["colorRgb"] = list(rgb_tuple)
            if algo_name is not None:
                seg_entry["algorithmName"] = algo_name
            exported_segments_meta.append(seg_entry)

        empty_fallback_frame = False
        if len(frame_planes) == 0:
            # DICOM Part 3 C.8.20.2 requires NumberOfFrames >= 1. Emit 1 zero-filled reference frame on z=0.
            empty_fallback_frame = True
            frame_planes.append(np.zeros((ny, nx), dtype=np.uint8))
            frame_meta.append((1, 0))
            referenced_z_set.add(0)
            exported_segments_meta[0]["emittedFrameCount"] = 1
            exported_segments_meta[0]["zeroFilledSliceCount"] = max(0, nz - 1)

        if emit_progress is not None:
            emit_progress(60, "encoding", f"Encoding {len(frame_planes)} DICOM BINARY SEG frames.")

        _check_cancelled(is_cancelled, output_dir, "export-seg-encode")

        # Build FileMeta + FileDataset
        file_meta = FileMetaDataset()
        file_meta.FileMetaInformationVersion = b"\x00\x01"
        file_meta.MediaStorageSOPClassUID = UID(SEG_SOP_CLASS_UID)
        file_meta.MediaStorageSOPInstanceUID = UID(seg_sop_uid)
        file_meta.TransferSyntaxUID = UID(EXPLICIT_VR_LITTLE_ENDIAN_UID)
        file_meta.ImplementationClassUID = UID(MEDICAL_SPATIAL_IMPL_CLASS_UID)
        file_meta.ImplementationVersionName = MEDICAL_SPATIAL_IMPL_VERSION_NAME

        ds = FileDataset(None, {}, file_meta=file_meta, preamble=b"\x00" * 128)
        ds.SpecificCharacterSet = "ISO_IR 192"

        # SOP Common / General Study / General Series / Frame of Reference / Equipment
        ds.SOPClassUID = UID(SEG_SOP_CLASS_UID)
        ds.SOPInstanceUID = UID(seg_sop_uid)
        ds.StudyInstanceUID = UID(study_uid)
        ds.SeriesInstanceUID = UID(seg_series_uid)
        ds.FrameOfReferenceUID = UID(for_uid)
        ds.Modality = "SEG"
        ds.SeriesNumber = 300
        ds.InstanceNumber = 1
        ds.SeriesDescription = series_desc
        ds.ContentLabel = "MEDSPATIAL_SEG"
        ds.ContentDescription = f"Research Only | status={approval_tag} | export={export_id}"[:64]
        ds.ContentCreatorName = "MedicalSpatial"
        ds.ContentDate = dicom_date
        ds.ContentTime = dicom_time
        ds.InstanceCreationDate = dicom_date
        ds.InstanceCreationTime = dicom_time
        ds.Manufacturer = "Medical Spatial Core"
        ds.ManufacturerModelName = "Medical Spatial Engine"
        ds.DeviceSerialNumber = "0"
        ds.SoftwareVersions = str(payload.get("provenance", {}).get("engineVersion", "0.1.0"))[:64]
        ds.PositionReferenceIndicator = ""
        ds.ImageType = ["DERIVED", "PRIMARY"]

        # Patient/Study minimal Type-2 attributes (strictly anonymized / non-PHI research defaults)
        ds.PatientName = ""
        ds.PatientID = ""
        ds.PatientBirthDate = ""
        ds.PatientSex = ""
        ds.StudyDate = dicom_date
        ds.StudyTime = dicom_time
        ds.ReferringPhysicianName = ""
        ds.StudyID = ""
        ds.AccessionNumber = ""

        # Image Pixel & Segmentation Image Module
        ds.SamplesPerPixel = 1
        ds.PhotometricInterpretation = "MONOCHROME2"
        ds.Rows = ny
        ds.Columns = nx
        ds.BitsAllocated = 1
        ds.BitsStored = 1
        ds.HighBit = 0
        ds.PixelRepresentation = 0
        ds.LossyImageCompression = "00"
        ds.SegmentationType = "BINARY"
        ds.NumberOfFrames = str(len(frame_planes))

        # ReferencedSeriesSequence (all referenced CT instances in sorted z order)
        ref_series_item = Dataset()
        ref_series_item.SeriesInstanceUID = UID(ct_series_uid)
        ref_inst_items: list[Dataset] = []
        for z_idx in sorted(referenced_z_set):
            inst_item = Dataset()
            inst_item.ReferencedSOPClassUID = UID(CT_SOP_CLASS_UID)
            inst_item.ReferencedSOPInstanceUID = UID(slices_by_z[z_idx]["sopInstanceUid"])
            ref_inst_items.append(inst_item)
        ref_series_item.ReferencedInstanceSequence = Sequence(ref_inst_items)
        ds.ReferencedSeriesSequence = Sequence([ref_series_item])

        # DimensionOrganizationSequence + DimensionIndexSequence (required by Slicer/DCMQI)
        dim_org_item = Dataset()
        dim_org_item.DimensionOrganizationUID = UID(dim_org_uid)
        ds.DimensionOrganizationSequence = Sequence([dim_org_item])

        dim_idx_1 = Dataset()
        dim_idx_1.DimensionOrganizationUID = UID(dim_org_uid)
        dim_idx_1.DimensionIndexPointer = pydicom.tag.Tag(0x0062, 0x000B)  # ReferencedSegmentNumber
        dim_idx_1.FunctionalGroupPointer = pydicom.tag.Tag(0x0062, 0x000A)  # SegmentIdentificationSequence
        dim_idx_2 = Dataset()
        dim_idx_2.DimensionOrganizationUID = UID(dim_org_uid)
        dim_idx_2.DimensionIndexPointer = pydicom.tag.Tag(0x0020, 0x0032)  # ImagePositionPatient
        dim_idx_2.FunctionalGroupPointer = pydicom.tag.Tag(0x0020, 0x9113)  # PlanePositionSequence
        ds.DimensionIndexSequence = Sequence([dim_idx_1, dim_idx_2])

        # SharedFunctionalGroupsSequence
        shared_fg = Dataset()
        plane_orient = Dataset()
        plane_orient.ImageOrientationPatient = [_format_ds_float(v) for v in iop_list]
        shared_fg.PlaneOrientationSequence = Sequence([plane_orient])

        pixel_measures = Dataset()
        pixel_measures.PixelSpacing = [_format_ds_float(pixel_spacing_yx[0]), _format_ds_float(pixel_spacing_yx[1])]
        pixel_measures.SliceThickness = _format_ds_float(dz)
        pixel_measures.SpacingBetweenSlices = _format_ds_float(dz)
        shared_fg.PixelMeasuresSequence = Sequence([pixel_measures])
        ds.SharedFunctionalGroupsSequence = Sequence([shared_fg])

        # SegmentSequence
        seg_seq_items: list[Dataset] = []
        for s_meta in exported_segments_meta:
            seg_item = Dataset()
            seg_item.SegmentNumber = int(s_meta["exportedSegmentNumber"])
            seg_item.SegmentLabel = str(s_meta["label"])[:64]
            if s_meta.get("description"):
                seg_item.SegmentDescription = str(s_meta["description"])[:64]
            seg_item.SegmentAlgorithmType = str(s_meta["algorithmType"])
            if s_meta.get("algorithmName") and seg_item.SegmentAlgorithmType != "MANUAL":
                seg_item.SegmentAlgorithmName = str(s_meta["algorithmName"])[:64]
            seg_item.RecommendedDisplayCIELabValue = list(s_meta["recommendedDisplayCIELab"])
            seg_item.SegmentedPropertyCategoryCodeSequence = Sequence(
                [_make_coded_seq_item(s_meta["segmentedPropertyCategory"])]
            )
            seg_item.SegmentedPropertyTypeCodeSequence = Sequence(
                [_make_coded_seq_item(s_meta["segmentedPropertyType"])]
            )
            seg_seq_items.append(seg_item)
        ds.SegmentSequence = Sequence(seg_seq_items)

        # PerFrameFunctionalGroupsSequence
        per_frame_items: list[Dataset] = []
        purpose_code = _make_coded_seq_item(
            {
                "codeValue": "121322",
                "codingSchemeDesignator": "DCM",
                "codeMeaning": "Source image for image processing operation",
            }
        )
        deriv_code = _make_coded_seq_item(
            {
                "codeValue": "113076",
                "codingSchemeDesignator": "DCM",
                "codeMeaning": "Segmentation",
            }
        )
        for exported_seg_num, z_idx in frame_meta:
            sl_info = slices_by_z[z_idx]
            fg = Dataset()

            # DerivationImageSequence -> SourceImageSequence
            src_img = Dataset()
            src_img.ReferencedSOPClassUID = UID(CT_SOP_CLASS_UID)
            src_img.ReferencedSOPInstanceUID = UID(sl_info["sopInstanceUid"])
            src_img.PurposeOfReferenceCodeSequence = Sequence([purpose_code])
            deriv_img = Dataset()
            deriv_img.SourceImageSequence = Sequence([src_img])
            deriv_img.DerivationCodeSequence = Sequence([deriv_code])
            fg.DerivationImageSequence = Sequence([deriv_img])

            # FrameContentSequence
            fc = Dataset()
            fc.DimensionIndexValues = [int(exported_seg_num), int(z_idx + 1)]
            fg.FrameContentSequence = Sequence([fc])

            # PlanePositionSequence
            pp = Dataset()
            pp.ImagePositionPatient = [_format_ds_float(v) for v in sl_info["ipp"]]
            fg.PlanePositionSequence = Sequence([pp])

            # SegmentIdentificationSequence
            sid = Dataset()
            sid.ReferencedSegmentNumber = int(exported_seg_num)
            fg.SegmentIdentificationSequence = Sequence([sid])

            per_frame_items.append(fg)
        ds.PerFrameFunctionalGroupsSequence = Sequence(per_frame_items)

        # Pack BINARY pixel data as a single contiguous little-endian bit stream (DICOM PS3.5 §8.1.1)
        flat_bits = np.concatenate([p.ravel(order="C") > 0 for p in frame_planes]).astype(
            np.uint8, copy=False
        )
        packed_bytes = np.packbits(flat_bits, bitorder="little").tobytes()
        if len(packed_bytes) % 2 == 1:
            packed_bytes += b"\x00"
        ds.PixelData = packed_bytes

        dicom_file_name = "segmentation.dcm"
        dicom_path = output_dir / dicom_file_name
        tmp_dicom_path = output_dir / f".{dicom_file_name}.{os.getpid()}.tmp"
        try:
            ds.save_as(str(tmp_dicom_path), enforce_file_format=True)
            os.replace(tmp_dicom_path, dicom_path)
        finally:
            if tmp_dicom_path.exists():
                tmp_dicom_path.unlink(missing_ok=True)

        dicom_raw_bytes = dicom_path.read_bytes()
        dicom_sha = _sha256_bytes(dicom_raw_bytes)
        dicom_len = len(dicom_raw_bytes)

        if emit_progress is not None:
            emit_progress(80, "verifying", "Independently reading back DICOM BINARY SEG with pydicom.")

        # Independent readback verification using pydicom.dcmread(force=False) + XOR == 0!
        verify_ds = pydicom.dcmread(str(dicom_path), force=False)
        if str(verify_ds.SOPClassUID) != SEG_SOP_CLASS_UID:
            raise ExportIoError("WORKER_FAILED", "Readback DICOM SEG SOPClassUID mismatch.")
        if str(verify_ds.file_meta.TransferSyntaxUID) != EXPLICIT_VR_LITTLE_ENDIAN_UID:
            raise ExportIoError("WORKER_FAILED", "Readback DICOM SEG TransferSyntaxUID mismatch.")
        if str(verify_ds.SegmentationType) != "BINARY":
            raise ExportIoError("WORKER_FAILED", "Readback DICOM SEG SegmentationType != BINARY.")
        if int(verify_ds.NumberOfFrames) != len(frame_planes):
            raise ExportIoError("WORKER_FAILED", "Readback DICOM SEG NumberOfFrames mismatch.")

        readback_arr = verify_ds.pixel_array
        if readback_arr.ndim == 2:
            readback_arr = readback_arr[np.newaxis, :, :]
        if readback_arr.shape != (len(frame_planes), ny, nx):
            raise ExportIoError(
                "WORKER_FAILED",
                f"Readback DICOM SEG pixel_array shape {list(readback_arr.shape)} mismatch.",
            )

        reconstructed_masks: dict[int, np.ndarray] = {
            int(s["exportedSegmentNumber"]): np.zeros((nz, ny, nx), dtype=np.uint8)
            for s in exported_segments_meta
        }
        for fi, fg in enumerate(verify_ds.PerFrameFunctionalGroupsSequence):
            r_seg_num = int(fg.SegmentIdentificationSequence[0].ReferencedSegmentNumber)
            r_sop_uid = str(
                fg.DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPInstanceUID
            )
            r_ipp = np.array(
                [float(v) for v in fg.PlanePositionSequence[0].ImagePositionPatient],
                dtype=np.float64,
            )
            exp_seg_num, exp_z = frame_meta[fi]
            if r_seg_num != exp_seg_num or r_sop_uid != slices_by_z[exp_z]["sopInstanceUid"]:
                raise ExportIoError(
                    "WORKER_FAILED",
                    f"Readback DICOM SEG frame {fi} segment/SOP reference mismatch.",
                )
            if float(np.linalg.norm(r_ipp - np.array(slices_by_z[exp_z]["ipp"]))) > 1e-4:
                raise ExportIoError(
                    "WORKER_FAILED",
                    f"Readback DICOM SEG frame {fi} ImagePositionPatient drift exceeded tolerance.",
                )
            reconstructed_masks[r_seg_num][exp_z] = (readback_arr[fi] > 0).astype(np.uint8)

        for exp_seg_num, src_mask in source_masks_by_exported_num.items():
            xor_count = int(
                np.count_nonzero((reconstructed_masks[exp_seg_num] > 0) != (src_mask > 0))
            )
            if xor_count != 0:
                raise ExportIoError(
                    "WORKER_FAILED",
                    f"Readback DICOM SEG XOR mismatch ({xor_count} voxels) on exported segment #{exp_seg_num}.",
                    details={
                        "reason": "DICOM_SEG_XOR_NON_ZERO",
                        "exportedSegmentNumber": exp_seg_num,
                        "xorVoxels": xor_count,
                    },
                )

        manifest_doc = {
            "schemaVersion": SCHEMA_VERSION,
            "format": EXPORT_SEG_FORMAT_ID,
            "exportId": export_id,
            "nonClinicalNotice": str(payload["nonClinicalNotice"]),
            "sourceSegmentation": payload["sourceSegmentation"],
            "sourceVolume": payload["sourceVolume"],
            "approvalStatus": payload["approvalStatus"],
            "dicom": {
                "sopClassUid": SEG_SOP_CLASS_UID,
                "transferSyntaxUid": EXPLICIT_VR_LITTLE_ENDIAN_UID,
                "segmentationType": "BINARY",
                "bitsAllocated": 1,
                "bitsStored": 1,
                "highBit": 0,
                "studyInstanceUid": study_uid,
                "seriesInstanceUid": seg_series_uid,
                "sopInstanceUid": seg_sop_uid,
                "frameOfReferenceUid": for_uid,
                "referencedCtSeriesInstanceUid": ct_series_uid,
                "referencedCtInstanceCount": len(referenced_z_set),
                "rows": ny,
                "columns": nx,
                "numberOfFrames": len(frame_planes),
                "omitEmptyFrames": omit_empty_frames,
                "emptyFallbackFrame": empty_fallback_frame,
                "seriesDescription": series_desc,
            },
            "spatial": {
                "coordinateSystem": "LPS",
                "unit": "mm",
                "frameId": str(grid["spatial"]["frameId"]),
                "dicomFrameOfReferenceUID": for_uid,
                "regularGrid": grid,
                "imageOrientationPatient": _round_list(iop_list, 8),
                "pixelSpacingMm": [_norm_zero(round(pixel_spacing_yx[0], 8)), _norm_zero(round(pixel_spacing_yx[1], 8))],
                "sliceSpacingMm": _norm_zero(round(dz, 8)),
            },
            "overlapPolicy": "allow-overlap",
            "segmentCount": len(exported_segments_meta),
            "segments": exported_segments_meta,
            "overlapSummary": payload.get("overlapSummary", []),
            "dicomFile": {
                "fileName": dicom_file_name,
                "sha256": dicom_sha,
                "byteLength": dicom_len,
                "mediaType": EXPORT_DICOM_SEG_MEDIA_TYPE,
            },
            "provenance": payload["provenance"],
        }

        manifest_file_name = "seg-manifest.json"
        manifest_bytes = (
            json.dumps(manifest_doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        ).encode("utf-8")
        manifest_sha = _atomic_write_bytes(
            output_dir / manifest_file_name, manifest_bytes
        )
        manifest_len = len(manifest_bytes)

        staged_files = [
            {
                "fileName": dicom_file_name,
                "role": "dicom-binary-seg",
                "sha256": dicom_sha,
                "byteLength": dicom_len,
                "mediaType": EXPORT_DICOM_SEG_MEDIA_TYPE,
            },
            {
                "fileName": manifest_file_name,
                "role": "dicom-seg-manifest",
                "sha256": manifest_sha,
                "byteLength": manifest_len,
                "mediaType": EXPORT_MANIFEST_JSON_MEDIA_TYPE,
            },
        ]

        if emit_progress is not None:
            emit_progress(95, "verified", "DICOM BINARY SEG and manifest verified (XOR=0).")

        return {
            "schemaVersion": SCHEMA_VERSION,
            "status": "ok",
            "exportId": export_id,
            "dicomFileName": dicom_file_name,
            "dicomSha256": dicom_sha,
            "dicomByteLength": dicom_len,
            "manifestFileName": manifest_file_name,
            "manifestSha256": manifest_sha,
            "manifestByteLength": manifest_len,
            "manifest": manifest_doc,
            "stagedFiles": staged_files,
        }
    except Exception:
        cleanup_staging_temp_files(output_dir)
        raise


# --- Formal VTP Surface Export & Independent vtkXMLPolyDataReader Verification ---


def _attach_vtk_field_string(polydata: Any, key: str, value: str) -> None:
    import vtk

    arr = vtk.vtkStringArray()
    arr.SetName(key)
    arr.InsertNextValue(sanitize_public_text(value, ""))
    polydata.GetFieldData().AddArray(arr)


def _attach_vtk_field_double(polydata: Any, key: str, value: float) -> None:
    import vtk

    arr = vtk.vtkDoubleArray()
    arr.SetName(key)
    arr.SetNumberOfComponents(1)
    arr.InsertNextValue(float(value))
    polydata.GetFieldData().AddArray(arr)


def _read_vtp_verified(vtp_path: pathlib.Path, label: str) -> tuple[Any, np.ndarray, np.ndarray, list[float]]:
    import vtk

    if not vtp_path.is_file() or vtp_path.stat().st_size == 0:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"{label} VTP file is missing or empty.",
            details={"reason": "CORRUPT_OR_INCOMPLETE_MESH"},
        )

    reader = vtk.vtkXMLPolyDataReader()
    reader.SetFileName(str(vtp_path))
    reader.Update()
    poly = reader.GetOutput()
    if poly is None or poly.GetNumberOfPoints() == 0 or poly.GetNumberOfPolys() == 0:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"{label} VTP contains no valid triangle geometry.",
            details={"reason": "CORRUPT_OR_INCOMPLETE_MESH"},
        )

    pts, tris = _extract_triangles_from_polydata(poly)
    if pts.shape[0] == 0 or tris.shape[0] == 0:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"{label} VTP contains 0 vertices or 0 triangles.",
            details={"reason": "CORRUPT_OR_INCOMPLETE_MESH"},
        )
    if not np.all(np.isfinite(pts)):
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"{label} VTP contains non-finite vertex coordinates.",
            details={"reason": "NON_FINITE_MESH_VERTICES"},
        )
    if int(np.max(tris)) >= pts.shape[0]:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"{label} VTP contains out-of-bounds triangle indices.",
            details={"reason": "INVALID_MESH_INDICES"},
        )
    degen_count = int(np.count_nonzero(_count_degenerate_triangles(pts, tris)))
    if degen_count > 0:
        raise ExportIoError(
            "CORRUPT_ASSET",
            f"{label} VTP contains {degen_count} degenerate triangle(s).",
            details={
                "reason": "DEGENERATE_TRIANGLES_PRESENT",
                "degenerateTriangleCount": degen_count,
            },
        )
    bounds = [
        _norm_zero(float(np.min(pts[:, 0]))),
        _norm_zero(float(np.max(pts[:, 0]))),
        _norm_zero(float(np.min(pts[:, 1]))),
        _norm_zero(float(np.max(pts[:, 1]))),
        _norm_zero(float(np.min(pts[:, 2]))),
        _norm_zero(float(np.max(pts[:, 2]))),
    ]
    return poly, pts, tris, bounds


def _extract_raw_unsimplified_polydata_for_error(
    *,
    manifest: dict[str, Any],
    checkpoint_path: pathlib.Path | None,
    grid: dict[str, Any],
    segment_id: str,
    available_heavy_bytes: int,
) -> Any | None:
    """Extract raw unsmoothed/undecimated 0.5 Flying Edges surface from source segment to measure exact simplification error."""
    if manifest.get("empty") is True or checkpoint_path is None or not checkpoint_path.is_file():
        return None
    bbox = manifest.get("bboxXYZ")
    if not isinstance(bbox, (list, tuple)) or len(bbox) != 6:
        return None
    x0, x1, y0, y1, z0, z1 = [int(v) for v in bbox]
    lx, ly, lz = x1 - x0, y1 - y0, z1 - z0
    if lx <= 0 or ly <= 0 or lz <= 0:
        return None
    padded_voxels = (lx + 2) * (ly + 2) * (lz + 2)
    if padded_voxels * 8 > available_heavy_bytes:
        return None

    import vtk
    from vtkmodules.util import numpy_support

    from .surface_reconstruct import _decode_cropped_mask_readonly_mmap

    nx, ny, nz = [int(v) for v in grid["dimensionsXYZ"]]
    cropped, _, _ = _decode_cropped_mask_readonly_mmap(
        manifest=manifest,
        checkpoint_path=checkpoint_path,
        segment_id=segment_id,
        nx=nx,
        ny=ny,
        nz=nz,
    )
    if cropped is None:
        return None

    padded = np.pad(cropped, ((1, 1), (1, 1), (1, 1)), mode="constant", constant_values=0)
    pz, py, px = padded.shape

    v2w = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    lin = v2w[:3, :3]
    origin_lps = v2w[:3, 3]
    padded_origin_lps = origin_lps + lin @ np.array([x0 - 1, y0 - 1, z0 - 1], dtype=np.float64)

    img = vtk.vtkImageData()
    img.SetDimensions(px, py, pz)
    img.SetOrigin(0.0, 0.0, 0.0)
    img.SetSpacing(1.0, 1.0, 1.0)
    vtk_scalars = numpy_support.numpy_to_vtk(
        np.ascontiguousarray(padded, dtype=np.uint8).ravel(order="C"),
        deep=True,
        array_type=vtk.VTK_UNSIGNED_CHAR,
    )
    img.GetPointData().SetScalars(vtk_scalars)

    fe = vtk.vtkFlyingEdges3D()
    fe.SetInputData(img)
    fe.SetValue(0, 0.5)
    fe.ComputeNormalsOff()
    fe.ComputeGradientsOff()
    fe.Update()

    tri = vtk.vtkTriangleFilter()
    tri.SetInputConnection(fe.GetOutputPort())
    tri.Update()

    mat = vtk.vtkMatrix4x4()
    for r in range(3):
        for c in range(3):
            mat.SetElement(r, c, float(lin[r, c]))
        mat.SetElement(r, 3, float(padded_origin_lps[r]))
    mat.SetElement(3, 0, 0.0)
    mat.SetElement(3, 1, 0.0)
    mat.SetElement(3, 2, 0.0)
    mat.SetElement(3, 3, 1.0)

    tf = vtk.vtkTransform()
    tf.SetMatrix(mat)
    tpf = vtk.vtkTransformFilter() if hasattr(vtk, "vtkTransformFilter") else vtk.vtkTransformPolyDataFilter()
    tpf.SetInputConnection(tri.GetOutputPort())
    tpf.SetTransform(tf)
    tpf.Update()
    return tpf.GetPolyDataOutput() if hasattr(tpf, "GetPolyDataOutput") else tpf.GetOutput()


def export_formal_mesh(
    payload: dict[str, Any],
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Export a pinned formal 3D VTP surface with embedded VTK FieldData & provenance/error manifest."""
    if not isinstance(payload, dict):
        raise ExportIoError("INVALID_ARGUMENT", "export.mesh payload must be a JSON object.")
    try:
        check_schema_version(payload)
        grid = validate_regular_grid(payload.get("grid"))
    except GeometryValidationError as exc:
        raise ExportIoError(exc.code, exc.message, details=exc.details) from exc

    export_id = str(payload.get("exportId") or "").strip()
    if not export_id:
        raise ExportIoError("INVALID_ARGUMENT", "exportId must be a non-empty string.")

    src_mesh = payload.get("sourceMesh")
    src_seg = payload.get("sourceSegmentation")
    if not isinstance(src_mesh, dict) or not isinstance(src_seg, dict):
        raise ExportIoError("INVALID_ARGUMENT", "sourceMesh and sourceSegmentation are required.")
    if src_mesh.get("meshRole") != "formal":
        raise ExportIoError(
            "UNSUPPORTED_FORMAT",
            f"Only formal meshes may be exported via export.mesh (got meshRole='{src_mesh.get('meshRole')}').",
            details={"reason": "PREVIEW_MESH_EXPORT_NOT_ALLOWED", "meshRole": src_mesh.get("meshRole")},
        )

    allowed_in = payload.get("allowedInputRoot")
    allowed_out = payload.get("allowedOutputRoot")
    vtp_in_path = _resolve_path_guarded(
        str(src_mesh.get("vtpPath") or ""),
        allowed_root=allowed_in,
        label="sourceMesh.vtpPath",
    )
    output_dir = _resolve_path_guarded(
        str(payload.get("outputDir") or ""),
        allowed_root=allowed_out,
        label="outputDir",
    )
    output_dir.mkdir(parents=True, exist_ok=True)

    # Pre-allocation memory budget check BEFORE loading VTP / building locators!
    budget_bytes, reserved_bytes, available_heavy, _ = resolve_worker_memory_budget(
        payload.get("limits")
    )
    exp_verts = int(src_mesh["expectedVertexCount"])
    exp_tris = int(src_mesh["expectedTriangleCount"])
    estimated_bytes = max(262_144, exp_verts * 96 + exp_tris * 192 + 262_144)
    if estimated_bytes > available_heavy:
        raise ExportIoError(
            "LIMIT_EXCEEDED",
            f"export.mesh estimated {estimated_bytes} bytes exceeds available heavy worker budget of {available_heavy} bytes.",
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": estimated_bytes,
                "budgetBytes": budget_bytes,
                "reservedInteractiveBytes": reserved_bytes,
                "availableHeavyBytes": available_heavy,
                "vertexCount": exp_verts,
                "triangleCount": exp_tris,
            },
            suggestions=[
                "Increase MS_WORKER_MAX_MEMORY_BYTES or export a decimated formal mesh.",
            ],
        )

    try:
        _check_cancelled(is_cancelled, output_dir, "export-mesh-verify-source")
        if not vtp_in_path.is_file():
            raise ExportIoError(
                "CORRUPT_ASSET",
                "Source formal VTP asset is missing from immutable storage.",
                details={"reason": "MISSING_FORMAL_VTP_ASSET"},
            )
        actual_in_sha = _sha256_bytes(vtp_in_path.read_bytes())
        if actual_in_sha != str(src_mesh["expectedVtpSha256"]):
            raise ExportIoError(
                "CORRUPT_ASSET",
                "Source formal VTP asset SHA-256 does not match catalog metadata.",
                details={"reason": "SOURCE_VTP_SHA256_MISMATCH"},
            )

        if emit_progress is not None:
            emit_progress(25, "verifying", "Reading and verifying source formal VTP surface.")

        poly, pts, tris, actual_bounds = _read_vtp_verified(vtp_in_path, "Source")
        if pts.shape[0] != exp_verts or tris.shape[0] != exp_tris:
            raise ExportIoError(
                "CORRUPT_ASSET",
                f"Source VTP geometry count mismatch: expected ({exp_verts} verts, {exp_tris} tris), got ({pts.shape[0]}, {tris.shape[0]}).",
                details={
                    "reason": "MESH_TOPOLOGY_MISMATCH",
                    "expectedVertexCount": exp_verts,
                    "actualVertexCount": int(pts.shape[0]),
                    "expectedTriangleCount": exp_tris,
                    "actualTriangleCount": int(tris.shape[0]),
                },
            )

        exp_bounds = [float(v) for v in src_mesh["expectedBoundsLPS"]]
        bounds_max_delta = max(abs(actual_bounds[i] - exp_bounds[i]) for i in range(6))
        if bounds_max_delta > BOUNDS_VERIFICATION_TOLERANCE_MM:
            raise ExportIoError(
                "SPATIAL_MISMATCH",
                f"Source VTP LPS bounds disagree with catalog metadata by {bounds_max_delta:.6f} mm.",
                details={
                    "reason": "MESH_BOUNDS_MISMATCH",
                    "expectedBoundsLPS": exp_bounds,
                    "actualBoundsLPS": actual_bounds,
                    "maxDeltaMm": bounds_max_delta,
                },
            )

        params = src_mesh["parameters"]
        smoothing_iters = int(params["smoothingIterations"])
        smoothing_pass_band = float(params["smoothingPassBand"])
        decimation_reduction = float(params["decimationTargetReduction"])
        is_simplified = smoothing_iters > 0 or decimation_reduction > 0.0

        src_mask_vol = float(src_mesh["sourceMaskVolumeMm3"])
        mesh_enc_vol = float(src_mesh["meshEnclosedVolumeMm3"])
        vol_delta = _norm_zero(mesh_enc_vol - src_mask_vol)
        vol_rel_pct = (
            _norm_zero(round((abs(vol_delta) / src_mask_vol) * 100.0, 6))
            if src_mask_vol > 0.0
            else None
        )

        max_err_mm: float | None = 0.0
        mean_err_mm: float | None = 0.0
        rms_err_mm: float | None = 0.0
        raw_ref_verts: int | None = int(pts.shape[0])
        raw_ref_tris: int | None = int(tris.shape[0])
        vert_reduction_ratio: float | None = 0.0
        tri_reduction_ratio: float | None = 0.0
        error_method = "exact-zero-unsimplified"

        if is_simplified:
            _check_cancelled(is_cancelled, output_dir, "export-mesh-simplification-error")
            if emit_progress is not None:
                emit_progress(50, "analyzing", "Measuring simplification/smoothing error against unsimplified surface.")
            raw_ckpt_manifest = src_seg.get("checkpointManifest")
            raw_ckpt_path_str = src_seg.get("checkpointPayloadPath")
            raw_ckpt_path = (
                _resolve_path_guarded(
                    str(raw_ckpt_path_str),
                    allowed_root=allowed_in,
                    label="sourceSegmentation.checkpointPayloadPath",
                )
                if raw_ckpt_path_str
                else None
            )
            raw_poly = (
                _extract_raw_unsimplified_polydata_for_error(
                    manifest=raw_ckpt_manifest,
                    checkpoint_path=raw_ckpt_path,
                    grid=grid,
                    segment_id=str(src_seg["segmentId"]),
                    available_heavy_bytes=max(0, available_heavy - estimated_bytes),
                )
                if isinstance(raw_ckpt_manifest, dict)
                else None
            )
            if raw_poly is not None and raw_poly.GetNumberOfCells() > 0:
                import vtk

                locator = vtk.vtkCellLocator()
                locator.SetDataSet(raw_poly)
                locator.BuildLocator()
                closest_pt = [0.0, 0.0, 0.0]
                cell_id = vtk.reference(0)
                sub_id = vtk.reference(0)
                dist2 = vtk.reference(0.0)
                dists = np.empty(pts.shape[0], dtype=np.float64)
                for i in range(pts.shape[0]):
                    locator.FindClosestPoint(
                        [float(pts[i, 0]), float(pts[i, 1]), float(pts[i, 2])],
                        closest_pt,
                        cell_id,
                        sub_id,
                        dist2,
                    )
                    dists[i] = math.sqrt(max(0.0, float(dist2)))
                max_err_mm = _norm_zero(round(float(np.max(dists)), 6))
                mean_err_mm = _norm_zero(round(float(np.mean(dists)), 6))
                rms_err_mm = _norm_zero(round(float(np.sqrt(np.mean(dists * dists))), 6))
                raw_ref_verts = int(raw_poly.GetNumberOfPoints())
                raw_ref_tris = int(raw_poly.GetNumberOfPolys())
                vert_reduction_ratio = (
                    _norm_zero(round(1.0 - (pts.shape[0] / raw_ref_verts), 6))
                    if raw_ref_verts > 0
                    else None
                )
                tri_reduction_ratio = (
                    _norm_zero(round(1.0 - (tris.shape[0] / raw_ref_tris), 6))
                    if raw_ref_tris > 0
                    else None
                )
                error_method = "vtk-cell-locator-vs-raw-flying-edges"
            else:
                max_err_mm = None
                mean_err_mm = None
                rms_err_mm = None
                raw_ref_verts = None
                raw_ref_tris = None
                vert_reduction_ratio = None
                tri_reduction_ratio = None
                error_method = "volume-delta-only"

        # Clone polydata and attach clean VTK FieldData metadata (zero host path leaks!)
        import vtk

        out_poly = vtk.vtkPolyData()
        out_poly.DeepCopy(poly)
        approval = payload["approvalStatus"]
        mesh_ref = src_mesh["ref"]
        seg_ref = src_seg["ref"]

        field_strings: list[tuple[str, str]] = [
            ("ms_export_id", export_id),
            ("ms_format", EXPORT_MESH_FORMAT_ID),
            ("ms_coordinate_system", "LPS"),
            ("ms_unit", "mm"),
            ("ms_frame_id", str(grid["spatial"]["frameId"])),
            ("ms_mesh_role", "formal"),
            ("ms_source_mesh", f"{mesh_ref['id']}@{mesh_ref['revision']}"),
            ("ms_source_segmentation", f"{seg_ref['id']}@{seg_ref['revision']}"),
            ("ms_segment_id", str(src_seg["segmentId"])),
            ("ms_segment_label", str(src_seg["label"])),
            ("ms_algorithm_id", str(src_mesh["algorithmId"])),
            ("ms_algorithm_version", str(src_mesh["algorithmVersion"])),
            ("ms_vtk_version", str(src_mesh["vtkVersion"])),
            ("ms_approval_status", str(approval["status"])),
            ("ms_error_measurement_method", error_method),
            ("ms_non_clinical_notice", str(payload["nonClinicalNotice"])),
        ]
        if grid["spatial"].get("dicomFrameOfReferenceUID"):
            field_strings.append(
                ("ms_dicom_frame_of_reference_uid", str(grid["spatial"]["dicomFrameOfReferenceUID"]))
            )
        for k, v in field_strings:
            _attach_vtk_field_string(out_poly, k, v)

        field_doubles: list[tuple[str, float]] = [
            ("ms_isovalue", float(src_mesh["isovalue"])),
            ("ms_smoothing_iterations", float(smoothing_iters)),
            ("ms_smoothing_pass_band", float(smoothing_pass_band)),
            ("ms_decimation_target_reduction", float(decimation_reduction)),
            ("ms_source_mask_volume_mm3", src_mask_vol),
            ("ms_mesh_enclosed_volume_mm3", mesh_enc_vol),
            ("ms_enclosed_volume_delta_mm3", vol_delta),
        ]
        if max_err_mm is not None:
            field_doubles.append(("ms_max_simplification_error_mm", max_err_mm))
        if mean_err_mm is not None:
            field_doubles.append(("ms_mean_simplification_error_mm", mean_err_mm))
        if rms_err_mm is not None:
            field_doubles.append(("ms_rms_simplification_error_mm", rms_err_mm))
        for k, v in field_doubles:
            _attach_vtk_field_double(out_poly, k, v)

        embedded_keys = [k for k, _ in field_strings] + [k for k, _ in field_doubles]

        _check_cancelled(is_cancelled, output_dir, "export-mesh-write")
        vtp_file_name = "surface.vtp"
        vtp_out_path = output_dir / vtp_file_name
        vtp_sha, vtp_len = _write_vtp_atomic(vtp_out_path, out_poly)

        if emit_progress is not None:
            emit_progress(85, "verifying", "Re-reading exported VTP with vtkXMLPolyDataReader.")

        # Independent readback verification on the exported VTP file!
        rb_poly, rb_pts, rb_tris, rb_bounds = _read_vtp_verified(vtp_out_path, "Exported")
        if rb_pts.shape[0] != exp_verts or rb_tris.shape[0] != exp_tris:
            raise ExportIoError(
                "WORKER_FAILED",
                "Exported VTP readback vertex/triangle count mismatch.",
                details={"reason": "EXPORTED_VTP_TOPOLOGY_MISMATCH"},
            )
        rb_bounds_delta = max(abs(rb_bounds[i] - exp_bounds[i]) for i in range(6))
        if rb_bounds_delta > BOUNDS_VERIFICATION_TOLERANCE_MM:
            raise ExportIoError(
                "SPATIAL_MISMATCH",
                f"Exported VTP readback bounds drifted by {rb_bounds_delta:.6f} mm.",
                details={"reason": "EXPORTED_VTP_BOUNDS_DRIFT", "maxDeltaMm": rb_bounds_delta},
            )
        rb_field_data = rb_poly.GetFieldData()
        for k in embedded_keys:
            if rb_field_data.GetAbstractArray(k) is None:
                raise ExportIoError(
                    "WORKER_FAILED",
                    f"Exported VTP missing embedded FieldData key '{k}' on readback.",
                    details={"reason": "EXPORTED_VTP_FIELDDATA_MISSING", "key": k},
                )

        manifest_doc = {
            "schemaVersion": SCHEMA_VERSION,
            "format": EXPORT_MESH_FORMAT_ID,
            "exportId": export_id,
            "nonClinicalNotice": str(payload["nonClinicalNotice"]),
            "sourceMesh": {
                "ref": mesh_ref,
                "name": str(src_mesh["name"]),
                "meshRole": "formal",
                "contentSha256": str(src_mesh["contentSha256"]),
                "surfaceSha256": str(src_mesh["surfaceSha256"]),
                "cacheKeySha256": str(src_mesh["cacheKeySha256"]),
            },
            "sourceSegmentation": {
                "ref": seg_ref,
                "contentSha256": str(src_seg["contentSha256"]),
                "logicalDigestSha256": str(src_seg["logicalDigestSha256"]),
                "sourceLogicalMaskSha256": str(src_seg["sourceLogicalMaskSha256"]),
                "segmentId": str(src_seg["segmentId"]),
                "segmentNumber": int(src_seg["segmentNumber"]),
                "label": str(src_seg["label"]),
            },
            "approvalStatus": approval,
            "spatial": {
                "coordinateSystem": "LPS",
                "unit": "mm",
                "frameId": str(grid["spatial"]["frameId"]),
                **(
                    {"dicomFrameOfReferenceUID": str(grid["spatial"]["dicomFrameOfReferenceUID"])}
                    if grid["spatial"].get("dicomFrameOfReferenceUID")
                    else {}
                ),
                "boundsLPS": rb_bounds,
                "grid": grid,
            },
            "algorithm": {
                "algorithmId": str(src_mesh["algorithmId"]),
                "algorithmVersion": str(src_mesh["algorithmVersion"]),
                "vtkVersion": str(src_mesh["vtkVersion"]),
                "isovalue": float(src_mesh["isovalue"]),
                "boundaryPadVoxels": int(src_mesh["boundaryPadVoxels"]),
            },
            "simplification": {
                "isSimplifiedOrSmoothed": is_simplified,
                "parameters": {
                    "smoothingIterations": smoothing_iters,
                    "smoothingPassBand": smoothing_pass_band,
                    "decimationTargetReduction": decimation_reduction,
                },
                "errorMeasurementMethod": error_method,
                "maxSimplificationErrorMm": max_err_mm,
                "meanSimplificationErrorMm": mean_err_mm,
                "rmsSimplificationErrorMm": rms_err_mm,
                "rawReferenceVertexCount": raw_ref_verts,
                "rawReferenceTriangleCount": raw_ref_tris,
                "vertexReductionRatio": vert_reduction_ratio,
                "triangleReductionRatio": tri_reduction_ratio,
                "enclosedVolumeDeltaMm3": vol_delta,
                "enclosedVolumeRelativeErrorPct": vol_rel_pct,
                "volumeMeasurementNote": str(src_mesh["volumeMeasurementNote"]),
            },
            "geometry": {
                "vertexCount": int(rb_pts.shape[0]),
                "triangleCount": int(rb_tris.shape[0]),
                "degenerateTriangleCount": 0,
                "surfaceAreaMm2": float(src_mesh["surfaceAreaMm2"]),
                "meshEnclosedVolumeMm3": mesh_enc_vol,
                "sourceMaskVoxelCount": int(src_mesh["sourceMaskVoxelCount"]),
                "sourceMaskVolumeMm3": src_mask_vol,
                "sourceMaskVolumeMl": float(src_mesh["sourceMaskVolumeMl"]),
                "verifiedBoundsMaxDeltaMm": _norm_zero(round(rb_bounds_delta, 8)),
            },
            "vtpFile": {
                "fileName": vtp_file_name,
                "sha256": vtp_sha,
                "byteLength": vtp_len,
                "mediaType": SURFACE_VTP_MEDIA_TYPE,
                "embeddedFieldDataKeys": embedded_keys,
            },
            "provenance": payload["provenance"],
        }

        manifest_file_name = "surface-manifest.json"
        manifest_bytes = (
            json.dumps(manifest_doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        ).encode("utf-8")
        manifest_sha = _atomic_write_bytes(
            output_dir / manifest_file_name, manifest_bytes
        )
        manifest_len = len(manifest_bytes)

        staged_files = [
            {
                "fileName": vtp_file_name,
                "role": "formal-surface-vtp",
                "sha256": vtp_sha,
                "byteLength": vtp_len,
                "mediaType": SURFACE_VTP_MEDIA_TYPE,
                "segmentId": str(src_seg["segmentId"]),
                "segmentNumber": int(src_seg["segmentNumber"]),
            },
            {
                "fileName": manifest_file_name,
                "role": "formal-surface-manifest",
                "sha256": manifest_sha,
                "byteLength": manifest_len,
                "mediaType": EXPORT_MANIFEST_JSON_MEDIA_TYPE,
            },
        ]

        if emit_progress is not None:
            emit_progress(95, "verified", "Formal VTP surface and manifest verified.")

        return {
            "schemaVersion": SCHEMA_VERSION,
            "status": "ok",
            "exportId": export_id,
            "vtpFileName": vtp_file_name,
            "vtpSha256": vtp_sha,
            "vtpByteLength": vtp_len,
            "manifestFileName": manifest_file_name,
            "manifestSha256": manifest_sha,
            "manifestByteLength": manifest_len,
            "manifest": manifest_doc,
            "stagedFiles": staged_files,
        }
    except Exception:
        cleanup_staging_temp_files(output_dir)
        raise
