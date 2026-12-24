"""Multi-frame DICOM BINARY SEG import (bound to pinned CT) and D05 local mask reader.

Implements Medical Spatial MS-13 (docs/plan.md §5.3–5.4, §7.1–7.2; Decisions D04, D05):
- Binds a multi-frame DICOM BINARY SEG directly to an already-imported pinned CT volume's
  RegularGrid and per-slice SOPInstanceUID / ImagePositionPatient geometry.
- Validates TransferSyntaxUID, Modality/SOPClassUID, SegmentationType == 'BINARY',
  FrameOfReferenceUID, matrix dimensions, orientation (IOP), PixelSpacing, per-frame
  SegmentNumber, unambiguous ReferencedSOPInstanceUID, duplicate/conflicting frames,
  and per-frame physical ImagePositionPatient alignment.
- Preserves labels, descriptions, algorithm metadata, DICOM coded entries
  (SegmentedPropertyCategoryCodeSequence / SegmentedPropertyTypeCodeSequence),
  and complete per-frame source SOP references.
- Reconstructs out-of-order and sparse inputs (zero-filling omitted slices) and preserves
  arbitrary overlapping voxels across independent per-segment binary masks.
- Encodes each segment using the production D05 8-slice Zstd level-1 checkpoint codec
  (empty objects store metadata only; non-empty objects store tight half-open bbox bit-packed
  chunks with per-chunk compressed/uncompressed SHA-256).
- Decodes ONLY intersecting D05 8-slice Zstd chunks via positional file I/O for
  `segmentation.readMask`, handling empty objects, non-byte-multiple widths, row padding,
  tail chunks, and sub-slice ROI offsets with exact LPS physical mapping.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import pathlib
import re
import zlib
from collections.abc import Callable
from typing import Any

import numpy as np
import pydicom
import zstandard as zstd

from .dicom_decode import (
    DEFAULT_TOLERANCE_IOP,
    DEFAULT_TOLERANCE_SEG_IPP_MM,
    DEFAULT_TOLERANCE_SPACING_MM,
    SEG_SOP_CLASS_UID,
    SUPPORTED_TRANSFER_SYNTAXES,
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _parse_finite_vector,
    _require_non_empty_uid,
    _resolve_authorized_path,
    _round_list,
    _sha256_bytes,
    _sha256_file,
    sanitize_public_text,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    DEFAULT_MAX_ALLOCATION_BYTES,
    SCHEMA_VERSION,
    GeometryValidationError,
    check_schema_version,
    validate_regular_grid,
)
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MaskCodecError,
    encode_mask_checkpoint,
    validate_mask_checkpoint_manifest,
)

MAX_READ_MASK_ROI_SLICES = 64
MAX_READ_MASK_ROI_BYTES = 64 * 1024 * 1024


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _extract_coded_entry(seq: Any) -> dict[str, Any] | None:
    if not seq or len(seq) == 0:
        return None
    item = seq[0]
    code_value = str(getattr(item, "CodeValue", "") or "").strip()
    scheme = str(getattr(item, "CodingSchemeDesignator", "") or "").strip()
    meaning = str(getattr(item, "CodeMeaning", "") or "").strip()
    version = str(getattr(item, "CodingSchemeVersion", "") or "").strip()
    if not (code_value and scheme and meaning):
        return None
    entry: dict[str, Any] = {
        "codeValue": sanitize_public_text(code_value, "unknown"),
        "codingSchemeDesignator": sanitize_public_text(scheme, "unknown"),
        "codeMeaning": sanitize_public_text(meaning, "unknown"),
    }
    if version:
        entry["codingSchemeVersion"] = sanitize_public_text(version, "1")
    return entry


def _make_stable_segment_id(segment_number: int, label: str, used_ids: set[str]) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")
    if len(slug) > 40:
        slug = slug[:40].rstrip("-")
    base = f"seg-{segment_number}-{slug}" if slug else f"seg-{segment_number}"
    candidate = base
    suffix = 2
    while candidate in used_ids:
        candidate = f"{base}-{suffix}"
        suffix += 1
    used_ids.add(candidate)
    return candidate


def compute_canonical_slice_digest(plane_2d: np.ndarray) -> str:
    """Compute canonical D05 per-slice SHA-256 digest matching dicom_decode.py."""
    if plane_2d.ndim != 2:
        raise ValueError("plane_2d must be a 2D [y, x] array.")
    ny, nx = plane_2d.shape
    if not np.any(plane_2d):
        return hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()
    prefix = f"bit-slice-v1\0{ny}x{nx}\0".encode("ascii")
    packed = np.packbits((plane_2d > 0).astype(np.uint8, copy=False), axis=1, bitorder="little")
    h = hashlib.sha256(prefix)
    h.update(packed.tobytes(order="C"))
    return h.hexdigest()


def compute_slice_digests_and_logical_sha256(mask_zyx: np.ndarray) -> tuple[list[str], str]:
    """Compute canonical per-slice SHA-256 digests and overall D05 logicalMaskSha256."""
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
    return slice_digests, hashlib.sha256(canonical_doc).hexdigest()


def compute_object_digest_sha256(
    *,
    regular_grid: dict[str, Any],
    segment_id: str,
    segment_number: int,
    label: str,
    category: dict[str, Any] | None,
    prop_type: dict[str, Any] | None,
    slice_digests: list[str],
) -> str:
    """Compute plan §7.2 per-object logical digest (invariant to bbox & compression)."""
    doc = json.dumps(
        {
            "version": 1,
            "grid": regular_grid,
            "segmentId": segment_id,
            "segmentNumber": int(segment_number),
            "label": label,
            "segmentedPropertyCategory": category,
            "segmentedPropertyType": prop_type,
            "sliceDigestsSha256": slice_digests,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(doc).hexdigest()


def compute_collection_content_digest_sha256(
    *,
    regular_grid: dict[str, Any],
    segments: list[dict[str, Any]],
) -> str:
    """Compute plan §7.2 collection logical content digest sorted by stable segmentId."""
    doc = json.dumps(
        {
            "version": 1,
            "grid": regular_grid,
            "segments": [
                {
                    "segmentId": s["segmentId"],
                    "objectDigestSha256": s["objectDigestSha256"],
                }
                for s in sorted(segments, key=lambda item: str(item["segmentId"]))
            ],
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(doc).hexdigest()


def _validate_target_ct(target_ct: Any) -> tuple[
    dict[str, Any],
    str,
    str,
    str,
    np.ndarray,
    np.ndarray,
    tuple[float, float],
    float,
    dict[str, int],
    dict[str, np.ndarray],
]:
    if not isinstance(target_ct, dict):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "targetCt must be a JSON object describing the pinned CT volume.",
            details={"field": "targetCt"},
        )

    study_uid = str(target_ct.get("studyInstanceUid") or "").strip()
    series_uid = str(target_ct.get("seriesInstanceUid") or "").strip()
    for_uid = str(target_ct.get("frameOfReferenceUid") or "").strip()
    if not (study_uid and series_uid and for_uid):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "targetCt must specify non-empty studyInstanceUid, seriesInstanceUid, and frameOfReferenceUid.",
            details={"field": "targetCt"},
        )

    raw_grid = target_ct.get("regularGrid")
    try:
        validated_grid = validate_regular_grid(raw_grid)
    except GeometryValidationError as exc:
        raise DicomDecodeError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated_grid["dimensionsXYZ"]]
    v2w = np.array(validated_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(v2w[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "Pinned CT regularGrid voxelToWorld affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE"},
        )
    voxel_volume_mm3 = abs(det)

    row_vec = v2w[:3, 0]
    col_vec = v2w[:3, 1]
    dx = float(np.linalg.norm(row_vec))
    dy = float(np.linalg.norm(col_vec))
    if dx <= AFFINE_SINGULARITY_EPSILON or dy <= AFFINE_SINGULARITY_EPSILON:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "Pinned CT regularGrid has degenerate in-plane spacing.",
            details={"reason": "DEGENERATE_SPACING"},
        )
    row_cos = row_vec / dx
    col_cos = col_vec / dy
    ct_iop = np.concatenate([row_cos, col_cos])
    ct_pixel_spacing_yx = (dy, dx)

    raw_slices = target_ct.get("slices")
    if not isinstance(raw_slices, list) or len(raw_slices) != nz:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"targetCt.slices length must match regularGrid depth nz={nz}.",
            details={
                "expectedSliceCount": nz,
                "actualSliceCount": len(raw_slices) if isinstance(raw_slices, list) else None,
            },
        )

    sop_to_z: dict[str, int] = {}
    sop_to_ipp: dict[str, np.ndarray] = {}
    seen_z: set[int] = set()
    for idx, sl in enumerate(raw_slices):
        if not isinstance(sl, dict):
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"targetCt.slices[{idx}] must be an object.",
            )
        z_index = sl.get("zIndex")
        sop_uid = str(sl.get("sopInstanceUid") or "").strip()
        ipp_raw = sl.get("imagePositionPatient")
        if not _is_strict_int(z_index) or z_index < 0 or z_index >= nz or z_index in seen_z:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"targetCt.slices[{idx}] has invalid or duplicate zIndex.",
            )
        if not sop_uid or sop_uid in sop_to_z:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"targetCt.slices[{idx}] has missing or duplicate sopInstanceUid.",
            )
        ipp = _parse_finite_vector(ipp_raw, 3, "imagePositionPatient", f"targetCt.slices[{idx}]")
        seen_z.add(z_index)
        sop_to_z[sop_uid] = z_index
        sop_to_ipp[sop_uid] = ipp

    canonical_grid = {
        **raw_grid,
        "dimensionsXYZ": [int(v) for v in validated_grid["dimensionsXYZ"]],
        "voxelToWorld": [_norm_zero(float(v)) for v in validated_grid["voxelToWorld"]],
    }

    return (
        canonical_grid,
        study_uid,
        series_uid,
        for_uid,
        v2w,
        ct_iop,
        ct_pixel_spacing_yx,
        voxel_volume_mm3,
        sop_to_z,
        sop_to_ipp,
    )


def import_binary_seg_for_ct(
    seg_file: str | pathlib.Path,
    output_dir: str | pathlib.Path,
    *,
    target_ct: dict[str, Any],
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    fractional_threshold: float | None = None,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES * 2,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Decode & validate a multi-frame BINARY, LABELMAP, or explicit-threshold FRACTIONAL SEG bound to a pinned CT."""
    input_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_input_root is not None:
        input_extra.append(("allowedInputRoot", allowed_input_root))
    output_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_output_root is not None:
        output_extra.append(("allowedOutputRoot", allowed_output_root))

    resolved_seg_file = _resolve_authorized_path(
        seg_file,
        allowed_root=allowed_root,
        label="segFile",
        extra_roots=input_extra or None,
    )
    resolved_output_dir = _resolve_authorized_path(
        output_dir,
        allowed_root=allowed_root,
        label="outputDir",
        extra_roots=output_extra or None,
    )

    if not resolved_seg_file.exists() or not resolved_seg_file.is_file():
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "SEG input file does not exist or is not a file.",
            details={"field": "segFile"},
        )

    if emit_stderr is not None:
        emit_stderr("[spatial-worker] segmentation.import validating target CT geometry and SEG headers")
    if emit_progress is not None:
        emit_progress(10, "decoding", "Validating pinned CT geometry and DICOM SEG headers.")

    (
        regular_grid,
        ct_study_uid,
        _ct_series_uid,
        ct_for_uid,
        _v2w,
        ct_iop,
        ct_pixel_spacing_yx,
        voxel_volume_mm3,
        sop_to_z,
        sop_to_ipp,
    ) = _validate_target_ct(target_ct)

    nx, ny, nz = [int(v) for v in regular_grid["dimensionsXYZ"]]
    seg_source_sha256 = _sha256_file(resolved_seg_file)
    seg_source_byte_length = int(resolved_seg_file.stat().st_size)

    try:
        seg_ds = pydicom.dcmread(resolved_seg_file, force=False)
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

    if fractional_threshold is not None:
        if (
            isinstance(fractional_threshold, bool)
            or not isinstance(fractional_threshold, (int, float))
            or not math.isfinite(float(fractional_threshold))
            or float(fractional_threshold) <= 0.0
            or float(fractional_threshold) > 1.0
        ):
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "fractionalThreshold must be a finite number strictly in (0, 1].",
                details={"field": "fractionalThreshold", "reason": "INVALID_FRACTIONAL_THRESHOLD"},
            )
        fractional_threshold = float(fractional_threshold)

    seg_type = str(getattr(seg_ds, "SegmentationType", "") or "").strip()
    if seg_type not in ("BINARY", "LABELMAP", "FRACTIONAL"):
        raise DicomDecodeError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported DICOM SegmentationType '{seg_type or '<missing>'}'; expected BINARY, LABELMAP, or FRACTIONAL.",
            details={
                "reason": "UNSUPPORTED_SEGMENTATION_TYPE",
                "supportedSegmentationTypes": ["BINARY", "LABELMAP", "FRACTIONAL"],
                "actualSegmentationType": seg_type or None,
            },
            suggestions=["Provide a DICOM BINARY, LABELMAP, or explicitly thresholded FRACTIONAL SEG file."],
        )

    max_fractional_value: int | None = None
    if seg_type == "FRACTIONAL":
        if fractional_threshold is None:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "DICOM FRACTIONAL SEG import requires an explicit fractionalThreshold in (0, 1].",
                details={
                    "reason": "MISSING_FRACTIONAL_THRESHOLD",
                    "field": "fractionalThreshold",
                    "actualSegmentationType": "FRACTIONAL",
                },
                suggestions=[
                    "Supply an explicit fractionalThreshold (e.g. 0.5) applied against MaximumFractionalValue."
                ],
            )
        raw_max_frac = getattr(seg_ds, "MaximumFractionalValue", None)
        if raw_max_frac is None:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "FRACTIONAL SEG is missing mandatory DICOM tag MaximumFractionalValue (0062,000E).",
                details={"reason": "MISSING_MAXIMUM_FRACTIONAL_VALUE"},
                suggestions=[
                    "Provide a compliant DICOM FRACTIONAL SEG with a positive integer MaximumFractionalValue (0062,000E)."
                ],
            )
        if isinstance(raw_max_frac, bool) or isinstance(raw_max_frac, float):
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "FRACTIONAL SEG MaximumFractionalValue must be a positive integer.",
                details={"reason": "INVALID_MAXIMUM_FRACTIONAL_VALUE"},
            )
        try:
            max_fractional_value = int(raw_max_frac)
        except (TypeError, ValueError) as exc:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "FRACTIONAL SEG has an invalid MaximumFractionalValue.",
                details={"reason": "INVALID_MAXIMUM_FRACTIONAL_VALUE"},
            ) from exc
        if max_fractional_value < 1:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                f"FRACTIONAL SEG MaximumFractionalValue must be >= 1 (got {max_fractional_value}).",
                details={
                    "reason": "INVALID_MAXIMUM_FRACTIONAL_VALUE",
                    "maximumFractionalValue": max_fractional_value,
                },
            )

    bits_allocated = int(getattr(seg_ds, "BitsAllocated", 0))
    bits_stored = int(getattr(seg_ds, "BitsStored", 0))
    high_bit = int(getattr(seg_ds, "HighBit", -1))
    pixel_rep = int(getattr(seg_ds, "PixelRepresentation", 0))
    if seg_type == "BINARY":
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
    else:
        if not (
            bits_allocated in (8, 16)
            and 1 <= bits_stored <= bits_allocated
            and high_bit == bits_stored - 1
            and pixel_rep == 0
        ):
            raise DicomDecodeError(
                "UNSUPPORTED_FORMAT",
                f"Unsupported {seg_type} SEG bit layout (BitsAllocated={bits_allocated}, BitsStored={bits_stored}, HighBit={high_bit}, PixelRepresentation={pixel_rep}).",
                details={
                    "reason": "UNSUPPORTED_SEG_BIT_LAYOUT",
                    "segmentationType": seg_type,
                    "bitsAllocated": bits_allocated,
                    "bitsStored": bits_stored,
                    "highBit": high_bit,
                },
            )
        if seg_type == "FRACTIONAL" and max_fractional_value is not None:
            max_stored_value = (1 << bits_stored) - 1
            if max_fractional_value > max_stored_value:
                raise DicomDecodeError(
                    "INVALID_ARGUMENT",
                    f"FRACTIONAL SEG MaximumFractionalValue ({max_fractional_value}) exceeds {bits_stored}-bit representable maximum ({max_stored_value}).",
                    details={
                        "reason": "INVALID_MAXIMUM_FRACTIONAL_VALUE",
                        "maximumFractionalValue": max_fractional_value,
                        "bitsStored": bits_stored,
                    },
                )

    seg_study_uid = _require_non_empty_uid(seg_ds, "StudyInstanceUID", "segFile")
    seg_series_uid = _require_non_empty_uid(seg_ds, "SeriesInstanceUID", "segFile")
    seg_sop_uid = _require_non_empty_uid(seg_ds, "SOPInstanceUID", "segFile")
    seg_for_uid = _require_non_empty_uid(seg_ds, "FrameOfReferenceUID", "segFile", spatial=True)

    if seg_for_uid != ct_for_uid:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            "SEG FrameOfReferenceUID does not match pinned CT FrameOfReferenceUID.",
            details={
                "reason": "FRAME_OF_REFERENCE_MISMATCH",
                "ctFrameOfReferenceUID": ct_for_uid,
                "segFrameOfReferenceUID": seg_for_uid,
            },
            suggestions=["Select the matching CT volume with the same FrameOfReferenceUID."],
        )

    seg_rows = int(getattr(seg_ds, "Rows", 0))
    seg_cols = int(getattr(seg_ds, "Columns", 0))
    if seg_rows != ny or seg_cols != nx:
        raise DicomDecodeError(
            "SPATIAL_MISMATCH",
            f"SEG matrix shape ({seg_rows}x{seg_cols}) does not match pinned CT ({ny}x{nx}).",
            details={
                "reason": "GRID_DIMENSIONS_MISMATCH",
                "ctRowsCols": [ny, nx],
                "segRowsCols": [seg_rows, seg_cols],
            },
            suggestions=["Import a SEG sampled on the exact pinned CT grid or resample explicitly."],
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
                    "SEG shared ImageOrientationPatient does not match pinned CT.",
                    details={
                        "reason": "SEG_IOP_MISMATCH",
                        "ctIOP": _round_list(ct_iop.tolist(), 6),
                        "segIOP": _round_list(seg_iop.tolist(), 6),
                        "maxDelta": float(np.max(np.abs(seg_iop - ct_iop))),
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
                    "SEG shared PixelSpacing does not match pinned CT.",
                    details={
                        "reason": "SEG_PIXEL_SPACING_MISMATCH",
                        "ctPixelSpacing": list(ct_pixel_spacing_yx),
                        "segPixelSpacing": seg_ps.tolist(),
                        "deltaMm": [
                            abs(float(seg_ps[0]) - ct_pixel_spacing_yx[0]),
                            abs(float(seg_ps[1]) - ct_pixel_spacing_yx[1]),
                        ],
                    },
                )
            shared_ps_checked = True

    # Parse SegmentSequence (labels, descriptions, algorithm, coded entries)
    seg_seq = getattr(seg_ds, "SegmentSequence", None)
    if not seg_seq or len(seg_seq) == 0:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "SEG file contains an empty or missing SegmentSequence.",
            details={"reason": "EMPTY_SEGMENT_SEQUENCE"},
        )

    seg_meta_by_num: dict[int, dict[str, Any]] = {}
    used_seg_ids: set[str] = set()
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
        raw_label = str(getattr(seg_item, "SegmentLabel", "") or "").strip()
        label = sanitize_public_text(raw_label, f"Segment_{seg_num}")
        raw_desc = str(getattr(seg_item, "SegmentDescription", "") or "").strip()
        description = sanitize_public_text(raw_desc, "") if raw_desc else None
        raw_algo_type = str(getattr(seg_item, "SegmentAlgorithmType", "") or "").strip()
        algo_type = sanitize_public_text(raw_algo_type, "") if raw_algo_type else None
        raw_algo_name = str(getattr(seg_item, "SegmentAlgorithmName", "") or "").strip()
        algo_name = sanitize_public_text(raw_algo_name, "") if raw_algo_name else None
        cat_entry = _extract_coded_entry(
            getattr(seg_item, "SegmentedPropertyCategoryCodeSequence", None)
        )
        prop_entry = _extract_coded_entry(
            getattr(seg_item, "SegmentedPropertyTypeCodeSequence", None)
        )
        seg_id = _make_stable_segment_id(seg_num, label, used_seg_ids)
        seg_meta_by_num[seg_num] = {
            "segmentId": seg_id,
            "segmentNumber": seg_num,
            "label": label,
            "description": description or None,
            "algorithmType": algo_type or None,
            "algorithmName": algo_name or None,
            "segmentedPropertyCategory": cat_entry,
            "segmentedPropertyType": prop_entry,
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

    # Pre-allocation cap checks for decoded SEG frames and independent per-segment uint8 masks
    bytes_per_pixel = 2 if bits_allocated == 16 else 1
    decoded_frames_bytes = frame_count * ny * nx * bytes_per_pixel
    if decoded_frames_bytes > max_allocation_bytes:
        raise DicomDecodeError(
            "LIMIT_EXCEEDED",
            f"Decoded SEG frames require {decoded_frames_bytes} bytes, exceeding cap of {max_allocation_bytes} bytes.",
            details={
                "reason": "SEG_FRAME_ALLOCATION_LIMIT_EXCEEDED",
                "frameCount": frame_count,
                "requiredBytes": decoded_frames_bytes,
                "maxAllocationBytes": max_allocation_bytes,
            },
        )

    total_mask_bytes = nz * ny * nx * len(seg_meta_by_num)
    if total_mask_bytes > max_allocation_bytes:
        raise DicomDecodeError(
            "LIMIT_EXCEEDED",
            f"Decoded segment masks require {total_mask_bytes} bytes, exceeding cap of {max_allocation_bytes} bytes.",
            details={"requiredBytes": total_mask_bytes, "maxAllocationBytes": max_allocation_bytes},
        )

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

    if emit_progress is not None:
        emit_progress(35, "mapping", f"Verifying {frame_count} SEG frames against pinned CT slices.")

    sorted_seg_nums = sorted(seg_meta_by_num.keys())
    masks: dict[int, np.ndarray] = {
        sn: np.zeros((nz, ny, nx), dtype=np.uint8, order="C") for sn in sorted_seg_nums
    }
    referenced_frame_counts: dict[int, int] = {sn: 0 for sn in sorted_seg_nums}
    frame_refs_by_seg: dict[int, list[dict[str, Any]]] = {sn: [] for sn in sorted_seg_nums}
    seen_seg_slice: dict[tuple[int, int], int] = {}
    seen_labelmap_slice: dict[int, int] = {}
    fractional_cutoff = (
        float(fractional_threshold) * float(max_fractional_value) - 1e-12
        if seg_type == "FRACTIONAL"
        and fractional_threshold is not None
        and max_fractional_value is not None
        else 0.0
    )

    for fi, fg in enumerate(per_frame_seq):
        seg_num: int | None = None
        if seg_type != "LABELMAP":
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
                    f"SEG frame {fi} ImageOrientationPatient does not match pinned CT.",
                    details={
                        "reason": "SEG_IOP_MISMATCH",
                        "frameIndex": fi,
                        **({"segmentNumber": seg_num} if seg_num is not None else {}),
                        "ctIOP": _round_list(ct_iop.tolist(), 6),
                        "segIOP": _round_list(f_iop.tolist(), 6),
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
                    f"SEG frame {fi} PixelSpacing does not match pinned CT.",
                    details={
                        "reason": "SEG_PIXEL_SPACING_MISMATCH",
                        "frameIndex": fi,
                        **({"segmentNumber": seg_num} if seg_num is not None else {}),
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

        # Resolve unambiguous referenced CT SOPInstanceUID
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
                f"SEG frame {fi} ambiguously references {len(ref_sops)} distinct CT SOPInstanceUIDs.",
                details={
                    "reason": "AMBIGUOUS_SOURCE_SOP_REFERENCE",
                    "frameIndex": fi,
                    **({"segmentNumber": seg_num} if seg_num is not None else {}),
                    "referencedSopInstanceUids": sorted(ref_sops),
                },
            )

        ref_sop = ref_sops[0] if ref_sops else ""
        if not ref_sop or ref_sop not in sop_to_z:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} references unknown or mismatched CT SOPInstanceUID '{ref_sop or '<missing>'}'.",
                details={
                    "reason": "DANGLING_SOURCE_SOP_REFERENCE",
                    "frameIndex": fi,
                    **({"segmentNumber": seg_num} if seg_num is not None else {}),
                    "referencedSopInstanceUid": ref_sop or None,
                    "targetCtStudyInstanceUid": ct_study_uid,
                },
                suggestions=["Verify the SEG belongs to the selected pinned CT volume."],
            )

        ct_z = sop_to_z[ref_sop]
        plane_pos_seq = getattr(fg, "PlanePositionSequence", None)
        if not plane_pos_seq or len(plane_pos_seq) == 0:
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"SEG frame {fi} is missing PlanePositionSequence.",
                details={
                    "reason": "MISSING_SEG_FRAME_IPP",
                    "frameIndex": fi,
                    **({"segmentNumber": seg_num} if seg_num is not None else {}),
                },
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
                f"SEG frame {fi} ImagePositionPatient differs from pinned CT slice z={ct_z} by {pos_err:.6f} mm.",
                details={
                    "reason": "SEG_FRAME_POSITION_MISMATCH",
                    "frameIndex": fi,
                    **({"segmentNumber": seg_num} if seg_num is not None else {}),
                    "ctSliceIndex": ct_z,
                    "referencedSopInstanceUid": ref_sop,
                    "positionErrorMm": pos_err,
                    "toleranceMm": DEFAULT_TOLERANCE_SEG_IPP_MM,
                },
            )

        if seg_type == "LABELMAP":
            if ct_z in seen_labelmap_slice:
                prior_fi = seen_labelmap_slice[ct_z]
                raise DicomDecodeError(
                    "SPATIAL_MISMATCH",
                    f"Duplicate LABELMAP SEG frame {fi} at CT slice z={ct_z} (already mapped by frame {prior_fi}).",
                    details={
                        "reason": "DUPLICATE_SEG_FRAME",
                        "conflicting": True,
                        "frameIndex": fi,
                        "priorFrameIndex": prior_fi,
                        "ctSliceIndex": ct_z,
                        "referencedSopInstanceUid": ref_sop,
                    },
                )
            label_plane = seg_arr[fi]
            unique_vals = [int(v) for v in np.unique(label_plane) if int(v) > 0]
            for label_val in unique_vals:
                if label_val not in masks:
                    raise DicomDecodeError(
                        "INVALID_ARGUMENT",
                        f"LABELMAP SEG frame {fi} contains pixel label {label_val} undefined in SegmentSequence.",
                        details={
                            "reason": "UNDEFINED_SEGMENT_NUMBER",
                            "frameIndex": fi,
                            "segmentNumber": label_val,
                            "definedSegments": sorted_seg_nums,
                        },
                    )
            seen_labelmap_slice[ct_z] = fi
            for sn in sorted_seg_nums:
                bin_plane = (label_plane == sn).astype(np.uint8, copy=False)
                masks[sn][ct_z] = bin_plane
                referenced_frame_counts[sn] += 1
                frame_refs_by_seg[sn].append(
                    {
                        "frameIndex": fi,
                        "ctSliceIndex": ct_z,
                        "referencedSopInstanceUid": ref_sop,
                        "imagePositionPatient": _round_list(frame_ipp.tolist(), 6),
                        "positionErrorMm": _norm_zero(round(pos_err, 8)),
                        "nonZeroVoxelCount": int(np.count_nonzero(bin_plane)),
                    }
                )
            continue

        assert seg_num is not None
        key = (seg_num, ct_z)
        if seg_type == "FRACTIONAL":
            assert max_fractional_value is not None
            frame_pixels = seg_arr[fi]
            if frame_pixels.size > 0:
                frame_max_val = int(np.max(frame_pixels))
                if frame_max_val > max_fractional_value:
                    raise DicomDecodeError(
                        "INVALID_ARGUMENT",
                        f"FRACTIONAL SEG frame {fi} contains value {frame_max_val} exceeding MaximumFractionalValue ({max_fractional_value}).",
                        details={
                            "reason": "FRACTIONAL_VALUE_EXCEEDS_MAXIMUM",
                            "frameIndex": fi,
                            "segmentNumber": seg_num,
                            "maxObservedValue": frame_max_val,
                            "maximumFractionalValue": max_fractional_value,
                        },
                    )
            frame_bin = (
                frame_pixels.astype(np.float64, copy=False) >= fractional_cutoff
            ).astype(np.uint8, copy=False)
        else:
            frame_bin = (seg_arr[fi] > 0).astype(np.uint8, copy=False)

        if key in seen_seg_slice:
            prior_fi = seen_seg_slice[key]
            conflicting = not bool(np.array_equal(masks[seg_num][ct_z], frame_bin))
            raise DicomDecodeError(
                "SPATIAL_MISMATCH",
                f"Duplicate/conflicting SEG frame {fi} for segment #{seg_num} at CT slice z={ct_z} (already mapped by frame {prior_fi}).",
                details={
                    "reason": "DUPLICATE_SEG_FRAME",
                    "conflicting": conflicting,
                    "frameIndex": fi,
                    "priorFrameIndex": prior_fi,
                    "segmentNumber": seg_num,
                    "ctSliceIndex": ct_z,
                    "referencedSopInstanceUid": ref_sop,
                },
            )

        seen_seg_slice[key] = fi
        referenced_frame_counts[seg_num] += 1
        masks[seg_num][ct_z] = frame_bin
        nonzero_count = int(np.count_nonzero(frame_bin))

        frame_refs_by_seg[seg_num].append(
            {
                "frameIndex": fi,
                "ctSliceIndex": ct_z,
                "referencedSopInstanceUid": ref_sop,
                "imagePositionPatient": _round_list(frame_ipp.tolist(), 6),
                "positionErrorMm": _norm_zero(round(pos_err, 8)),
                "nonZeroVoxelCount": nonzero_count,
            }
        )

    if emit_progress is not None:
        emit_progress(60, "encoding", f"Encoding {len(sorted_seg_nums)} segment(s) with D05 8-slice Zstd checkpoints.")

    resolved_output_dir.mkdir(parents=True, exist_ok=True)
    segments_out: list[dict[str, Any]] = []
    labels_by_num: dict[int, str] = {}
    ids_by_num: dict[int, str] = {}

    for sn in sorted_seg_nums:
        meta = seg_meta_by_num[sn]
        seg_id = str(meta["segmentId"])
        label = str(meta["label"])
        labels_by_num[sn] = label
        ids_by_num[sn] = seg_id
        mask = masks[sn]

        voxel_count = int(np.count_nonzero(mask))
        vol_mm3 = voxel_count * voxel_volume_mm3
        vol_ml = vol_mm3 / 1000.0
        non_empty_slices = [int(z) for z in np.flatnonzero(np.any(mask, axis=(1, 2))).tolist()]
        ref_frames = referenced_frame_counts[sn]

        slice_digests, logical_mask_sha = compute_slice_digests_and_logical_sha256(mask)
        object_digest_sha = compute_object_digest_sha256(
            regular_grid=regular_grid,
            segment_id=seg_id,
            segment_number=sn,
            label=label,
            category=meta["segmentedPropertyCategory"],
            prop_type=meta["segmentedPropertyType"],
            slice_digests=slice_digests,
        )

        try:
            checkpoint_manifest, checkpoint_payload = encode_mask_checkpoint(
                mask,
                reference_grid=regular_grid,
                segment_number=sn,
                segment_label=label,
                codec=DEFAULT_MASK_CODEC,
                compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
                chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
            )
        except MaskCodecError as exc:
            raise DicomDecodeError(
                exc.code,
                exc.message,
                details=exc.details,
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

        staged_ckpt_name: str | None = None
        ckpt_sha: str | None = None
        ckpt_byte_len = 0
        if not checkpoint_manifest["empty"]:
            staged_ckpt_name = f"checkpoint_seg_{sn}.d05.bin"
            ckpt_sha = _atomic_write_bytes(
                resolved_output_dir / staged_ckpt_name,
                checkpoint_payload,
            )
            ckpt_byte_len = len(checkpoint_payload)

        sorted_frame_refs = sorted(
            frame_refs_by_seg[sn],
            key=lambda r: (int(r["ctSliceIndex"]), int(r["frameIndex"])),
        )

        seg_entry: dict[str, Any] = {
            "segmentId": seg_id,
            "segmentNumber": sn,
            "label": label,
            **({"description": meta["description"]} if meta["description"] else {}),
            **({"algorithmType": meta["algorithmType"]} if meta["algorithmType"] else {}),
            **({"algorithmName": meta["algorithmName"]} if meta["algorithmName"] else {}),
            **(
                {"segmentedPropertyCategory": meta["segmentedPropertyCategory"]}
                if meta["segmentedPropertyCategory"]
                else {}
            ),
            **(
                {"segmentedPropertyType": meta["segmentedPropertyType"]}
                if meta["segmentedPropertyType"]
                else {}
            ),
            "voxelCount": voxel_count,
            "volumeMm3": _norm_zero(round(vol_mm3, 6)),
            "volumeMl": _norm_zero(round(vol_ml, 6)),
            "bboxIjk": checkpoint_manifest["bboxXYZ"],
            "nonEmptySlices": non_empty_slices,
            "nonEmptySliceCount": len(non_empty_slices),
            "referencedFrameCount": ref_frames,
            "zeroFilledSliceCount": nz - ref_frames,
            "sliceDigestsSha256": slice_digests,
            "logicalMaskSha256": logical_mask_sha,
            "objectDigestSha256": object_digest_sha,
            "checkpointIndex": checkpoint_manifest,
            "stagedCheckpointFileName": staged_ckpt_name,
            "checkpointFileSha256": ckpt_sha,
            "checkpointFileByteLength": ckpt_byte_len,
            "sourceFrameCount": ref_frames,
            "sourceSopReferences": sorted_frame_refs,
        }
        segments_out.append(seg_entry)

    # Pairwise overlap summary across all segment pairs (a < b)
    overlap_summary: list[dict[str, Any]] = []
    counts_by_num = {int(s["segmentNumber"]): int(s["voxelCount"]) for s in segments_out}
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
            overlap_summary.append(
                {
                    "segmentIds": [ids_by_num[sn_a], ids_by_num[sn_b]],
                    "segmentNumbers": [sn_a, sn_b],
                    "segmentLabels": [labels_by_num[sn_a], labels_by_num[sn_b]],
                    "overlapVoxelCount": ov_count,
                    "overlapVolumeMm3": _norm_zero(round(ov_mm3, 6)),
                    "overlapVolumeMl": _norm_zero(round(ov_ml, 6)),
                    "relation": relation,
                }
            )

    content_digest = compute_collection_content_digest_sha256(
        regular_grid=regular_grid,
        segments=segments_out,
    )

    # Exact MS-04 logical digest formula for bit-for-bit cross-check
    seg_digest_input = {
        "version": 1,
        "grid": regular_grid,
        "segments": [
            {
                "segmentNumber": s["segmentNumber"],
                "segmentLabel": s["label"],
                "logicalMaskSha256": s["logicalMaskSha256"],
            }
            for s in segments_out
        ],
    }
    segmentation_logical_digest = hashlib.sha256(
        json.dumps(seg_digest_input, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).hexdigest()

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] segmentation.import staged segments={len(segments_out)} "
            f"frames={frame_count} logicalDigest={segmentation_logical_digest[:12]}"
        )
    if emit_progress is not None:
        emit_progress(90, "staged", "SEG D05 checkpoints staged for Core verification.")

    source_seg_out: dict[str, Any] = {
        "sopInstanceUid": seg_sop_uid,
        "seriesInstanceUid": seg_series_uid,
        "studyInstanceUid": seg_study_uid,
        "frameOfReferenceUid": seg_for_uid,
        "transferSyntaxUid": seg_ts,
        "segmentationType": "BINARY",
        "sourceSegmentationType": seg_type,
        "frameCount": frame_count,
        "sourceFileName": resolved_seg_file.name,
        "sourceSha256": seg_source_sha256,
        "sourceByteLength": seg_source_byte_length,
    }
    if seg_type == "FRACTIONAL" and fractional_threshold is not None and max_fractional_value is not None:
        source_seg_out["fractionalThreshold"] = fractional_threshold
        source_seg_out["maximumFractionalValue"] = max_fractional_value

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "sourceSeg": source_seg_out,
        "regularGrid": regular_grid,
        "segmentCount": len(segments_out),
        "segments": segments_out,
        "overlapSummary": overlap_summary,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": segmentation_logical_digest,
    }


def _read_and_verify_chunk_from_file(
    fh: Any,
    entry: dict[str, Any],
    *,
    codec: str,
    zstd_decompressor: zstd.ZstdDecompressor | None,
) -> bytes:
    offset = int(entry["byteOffset"])
    comp_len = int(entry["compressedByteLength"])
    expected_uncomp_len = int(entry["uncompressedByteLength"])

    fh.seek(offset)
    comp_bytes = fh.read(comp_len)
    if len(comp_bytes) != comp_len:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Chunk {entry['chunkIndex']} compressed slice is truncated on disk.",
            details={"reason": "TRUNCATED_CHUNK", "chunkIndex": entry["chunkIndex"]},
        )

    if _sha256_bytes(comp_bytes) != entry["compressedSha256"]:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Chunk {entry['chunkIndex']} compressed SHA-256 verification failed.",
            details={"reason": "COMPRESSED_CHECKSUM_MISMATCH", "chunkIndex": entry["chunkIndex"]},
        )

    try:
        if zstd_decompressor is not None:
            raw_bytes = zstd_decompressor.decompress(
                comp_bytes,
                max_output_size=expected_uncomp_len,
            )
        else:
            decomp = zlib.decompressobj()
            raw_bytes = decomp.decompress(comp_bytes, expected_uncomp_len + 1)
            if decomp.unconsumed_tail or not decomp.eof or len(raw_bytes) > expected_uncomp_len:
                raise MaskCodecError(
                    "CORRUPT_ASSET",
                    f"Chunk {entry['chunkIndex']} zlib stream exceeded expected uncompressed length {expected_uncomp_len}.",
                    details={"reason": "UNCOMPRESSED_LENGTH_MISMATCH", "chunkIndex": entry["chunkIndex"]},
                )
    except MaskCodecError:
        raise
    except Exception as exc:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Failed to decompress chunk {entry['chunkIndex']} with codec '{codec}'.",
            details={
                "reason": "DECOMPRESSION_FAILED",
                "chunkIndex": entry["chunkIndex"],
                "codec": codec,
                "errorType": type(exc).__name__,
            },
        ) from exc

    if len(raw_bytes) != expected_uncomp_len:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Chunk {entry['chunkIndex']} decompressed length {len(raw_bytes)} does not match expected {expected_uncomp_len}.",
            details={
                "reason": "UNCOMPRESSED_LENGTH_MISMATCH",
                "chunkIndex": entry["chunkIndex"],
                "expectedByteLength": expected_uncomp_len,
                "actualByteLength": len(raw_bytes),
            },
        )

    if _sha256_bytes(raw_bytes) != entry["uncompressedSha256"]:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Chunk {entry['chunkIndex']} uncompressed SHA-256 verification failed.",
            details={"reason": "UNCOMPRESSED_CHECKSUM_MISMATCH", "chunkIndex": entry["chunkIndex"]},
        )

    return raw_bytes


def read_mask_checkpoint_roi(
    *,
    checkpoint_manifest: dict[str, Any],
    checkpoint_payload_path: str | pathlib.Path | None,
    roi_ijk: list[int],
    encoding: str = "packed-lsb",
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    expected_full_slice_digests: list[str] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Decode ONLY intersecting D05 8-slice Zstd chunk(s) for a global ROI."""
    if encoding not in ("packed-lsb", "u8-base64"):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"Unsupported mask read encoding '{encoding}'.",
            details={"field": "encoding"},
        )

    if not isinstance(roi_ijk, (list, tuple)) or len(roi_ijk) != 6 or not all(_is_strict_int(v) for v in roi_ijk):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "roiIjk must be a 6-integer tuple [x0, x1, y0, y1, z0, z1].",
            details={"field": "roiIjk"},
        )

    try:
        info = validate_mask_checkpoint_manifest(checkpoint_manifest)
    except MaskCodecError as exc:
        raise DicomDecodeError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx: int = info["nx"]
    ny: int = info["ny"]
    nz: int = info["nz"]
    x0, x1, y0, y1, z0, z1 = [int(v) for v in roi_ijk]

    if not (0 <= x0 < x1 <= nx and 0 <= y0 < y1 <= ny and 0 <= z0 < z1 <= nz):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            f"Requested ROI {[x0, x1, y0, y1, z0, z1]} is out of grid bounds {[nx, ny, nz]}.",
            details={"roiIjk": [x0, x1, y0, y1, z0, z1], "dimensionsXYZ": [nx, ny, nz]},
        )

    dx, dy, dz = x1 - x0, y1 - y0, z1 - z0
    if dz > MAX_READ_MASK_ROI_SLICES:
        raise DicomDecodeError(
            "LIMIT_EXCEEDED",
            f"Requested ROI depth {dz} exceeds single-read limit of {MAX_READ_MASK_ROI_SLICES} slices.",
            details={"requestedSlices": dz, "maxSlices": MAX_READ_MASK_ROI_SLICES},
            suggestions=["Request a smaller zRange or roiIjk batch."],
        )

    roi_uncompressed_bytes = dx * dy * dz
    if roi_uncompressed_bytes > MAX_READ_MASK_ROI_BYTES:
        raise DicomDecodeError(
            "LIMIT_EXCEEDED",
            f"Requested ROI requires {roi_uncompressed_bytes} bytes, exceeding limit of {MAX_READ_MASK_ROI_BYTES} bytes.",
            details={"requiredBytes": roi_uncompressed_bytes, "maxBytes": MAX_READ_MASK_ROI_BYTES},
        )

    roi_u8 = np.zeros((dz, dy, dx), dtype=np.uint8, order="C")
    decoded_chunk_indices: list[int] = []
    empty_full_slice_digest = hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()
    full_slice_digests_by_z: dict[int, str] = {}

    is_empty: bool = info["empty"]
    bbox: tuple[int, int, int, int, int, int] | None = info["bbox"]

    if not is_empty and bbox is not None:
        bx0, bx1, by0, by1, bz0, bz1 = bbox
        ix0, ix1 = max(x0, bx0), min(x1, bx1)
        iy0, iy1 = max(y0, by0), min(y1, by1)
        iz0, iz1 = max(z0, bz0), min(z1, bz1)

        xy_intersects = ix0 < ix1 and iy0 < iy1
        needs_decode_for_digests = expected_full_slice_digests is None
        if iz0 < iz1 and (xy_intersects or needs_decode_for_digests):
            if not checkpoint_payload_path:
                raise DicomDecodeError(
                    "CORRUPT_ASSET",
                    "Non-empty mask checkpoint requires checkpointPayloadPath.",
                    details={"reason": "MISSING_CHECKPOINT_PAYLOAD_PATH"},
                )
            input_extra: list[tuple[str, str | pathlib.Path]] = []
            if allowed_input_root is not None:
                input_extra.append(("allowedInputRoot", allowed_input_root))
            resolved_payload_path = _resolve_authorized_path(
                checkpoint_payload_path,
                allowed_root=allowed_root,
                label="checkpointPayloadPath",
                extra_roots=input_extra or None,
            )
            if not resolved_payload_path.exists() or not resolved_payload_path.is_file():
                raise DicomDecodeError(
                    "CORRUPT_ASSET",
                    "Mask checkpoint payload asset is missing from immutable storage.",
                    details={"reason": "MISSING_CHECKPOINT_ASSET"},
                )

            actual_file_len = int(resolved_payload_path.stat().st_size)
            declared_len = int(info["payload_byte_length"])
            if actual_file_len < declared_len:
                raise DicomDecodeError(
                    "CORRUPT_ASSET",
                    f"Mask checkpoint payload file is truncated ({actual_file_len} < {declared_len} bytes).",
                    details={
                        "reason": "TRUNCATED_PAYLOAD",
                        "expectedByteLength": declared_len,
                        "actualByteLength": actual_file_len,
                    },
                )

            lx: int = info["lx"]
            ly: int = info["ly"]
            row_stride: int = info["row_stride_bytes"]
            codec: str = info["codec"]
            zstd_decompressor = zstd.ZstdDecompressor() if codec == "zstd" else None

            # Select ONLY chunks whose global Z range intersects [iz0, iz1)
            intersecting_chunks = [
                entry
                for entry in info["chunks"]
                if int(entry["globalZEnd"]) > iz0 and int(entry["globalZStart"]) < iz1
            ]

            try:
                with resolved_payload_path.open("rb") as fh:
                    for entry in intersecting_chunks:
                        raw_chunk = _read_and_verify_chunk_from_file(
                            fh,
                            entry,
                            codec=codec,
                            zstd_decompressor=zstd_decompressor,
                        )
                        decoded_chunk_indices.append(int(entry["chunkIndex"]))
                        gz_s = int(entry["globalZStart"])
                        gz_e = int(entry["globalZEnd"])
                        chunk_depth = gz_e - gz_s
                        packed_chunk = np.frombuffer(raw_chunk, dtype=np.uint8).reshape(
                            (chunk_depth, ly, row_stride)
                        )
                        unpacked_chunk = np.unpackbits(
                            packed_chunk,
                            axis=2,
                            count=lx,
                            bitorder="little",
                        )

                        slice_start = max(iz0, gz_s)
                        slice_end = min(iz1, gz_e)
                        for gz in range(slice_start, slice_end):
                            crop_plane = unpacked_chunk[gz - gz_s]
                            if xy_intersects:
                                roi_u8[
                                    gz - z0,
                                    iy0 - y0 : iy1 - y0,
                                    ix0 - x0 : ix1 - x0,
                                ] = crop_plane[iy0 - by0 : iy1 - by0, ix0 - bx0 : ix1 - bx0]

                            # Compute canonical full-slice digest directly from this already-decoded crop plane
                            full_plane = np.zeros((ny, nx), dtype=np.uint8)
                            full_plane[by0:by1, bx0:bx1] = crop_plane
                            full_slice_digests_by_z[gz] = compute_canonical_slice_digest(full_plane)
            except MaskCodecError as exc:
                raise DicomDecodeError(
                    exc.code,
                    exc.message,
                    details=exc.details,
                    retryable=exc.retryable,
                    suggestions=exc.suggestions,
                ) from exc

    # Build per-slice digest array for all z in [z0, z1)
    slice_digests_out: list[dict[str, Any]] = []
    for idx, gz in enumerate(range(z0, z1)):
        roi_plane = roi_u8[idx]
        roi_digest = compute_canonical_slice_digest(roi_plane)
        if gz in full_slice_digests_by_z:
            full_digest = full_slice_digests_by_z[gz]
        elif (
            expected_full_slice_digests is not None
            and idx < len(expected_full_slice_digests)
        ):
            full_digest = str(expected_full_slice_digests[idx])
        else:
            full_digest = empty_full_slice_digest
        slice_digests_out.append(
            {
                "zIndex": gz,
                "roiDigestSha256": roi_digest,
                "fullSliceCanonicalDigestSha256": full_digest,
                "nonEmptyVoxelCount": int(np.count_nonzero(roi_plane)),
            }
        )

    if encoding == "packed-lsb":
        packed_roi = np.ascontiguousarray(np.packbits(roi_u8, axis=2, bitorder="little"))
        row_stride_bytes = int(packed_roi.shape[2])
        assert row_stride_bytes == math.ceil(dx / 8)
        out_bytes = packed_roi.tobytes(order="C")
    else:
        row_stride_bytes = dx
        out_bytes = roi_u8.tobytes(order="C")

    # Compute exact physical LPS mapping for ROI local origin [0, 0, 0] -> global [x0, y0, z0]
    ref_grid = checkpoint_manifest["referenceGrid"]
    v2w = np.array(ref_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    origin_lps = (v2w @ np.array([float(x0), float(y0), float(z0), 1.0], dtype=np.float64))[:3]
    roi_v2w = v2w.copy()
    roi_v2w[:3, 3] = origin_lps

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] segmentation.readMask roi={[x0, x1, y0, y1, z0, z1]} "
            f"chunksDecoded={decoded_chunk_indices} bytes={len(out_bytes)}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "empty": is_empty,
        "roiIjk": [x0, x1, y0, y1, z0, z1],
        "originIjk": [x0, y0, z0],
        "dimensionsXYZ": [dx, dy, dz],
        "rowStrideBytes": row_stride_bytes,
        "encoding": encoding,
        "bitOrder": "little",
        "dataBase64": base64.b64encode(out_bytes).decode("ascii"),
        "dataSha256": _sha256_bytes(out_bytes),
        "dataByteLength": len(out_bytes),
        "nonEmptyVoxelCount": int(np.count_nonzero(roi_u8)),
        "decodedChunkIndices": sorted(decoded_chunk_indices),
        "sliceDigestsSha256": slice_digests_out,
        "physicalMapping": {
            "coordinateSystem": "LPS",
            "unit": "mm",
            "frameId": str(ref_grid["spatial"]["frameId"]),
            "originLPS": _round_list(origin_lps.tolist(), 6),
            "stepXLPS": _round_list(v2w[:3, 0].tolist(), 6),
            "stepYLPS": _round_list(v2w[:3, 1].tolist(), 6),
            "stepZLPS": _round_list(v2w[:3, 2].tolist(), 6),
            "voxelToWorld": [_norm_zero(float(v)) for v in roi_v2w.reshape(16).tolist()],
        },
    }


def run_seg_import_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `segmentation.import`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        code = getattr(exc, "code", "INVALID_ARGUMENT")
        message = getattr(exc, "message", "Invalid segmentation.import request payload.")
        details = getattr(exc, "details", None)
        suggestions = getattr(exc, "suggestions", None)
        raise DicomDecodeError(code, message, details=details, suggestions=suggestions) from exc

    seg_file = payload.get("segFile")
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")
    target_ct = payload.get("targetCt")
    fractional_threshold = payload.get("fractionalThreshold")

    if not isinstance(seg_file, str) or not seg_file.strip():
        raise DicomDecodeError("INVALID_ARGUMENT", "segFile must be a non-empty string.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise DicomDecodeError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")
    if allowed_root is not None and (not isinstance(allowed_root, str) or not allowed_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedRoot must be a non-empty string when provided.")
    if allowed_input_root is not None and (not isinstance(allowed_input_root, str) or not allowed_input_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedInputRoot must be a non-empty string when provided.")
    if allowed_output_root is not None and (not isinstance(allowed_output_root, str) or not allowed_output_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedOutputRoot must be a non-empty string when provided.")

    return import_binary_seg_for_ct(
        seg_file=seg_file,
        output_dir=output_dir,
        target_ct=target_ct,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        allowed_output_root=allowed_output_root,
        fractional_threshold=fractional_threshold,
        emit_progress=emit_progress,
        emit_stderr=emit_stderr,
    )


def run_seg_read_mask_operation(
    payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `segmentation.readMask`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        code = getattr(exc, "code", "INVALID_ARGUMENT")
        message = getattr(exc, "message", "Invalid segmentation.readMask request payload.")
        details = getattr(exc, "details", None)
        suggestions = getattr(exc, "suggestions", None)
        raise DicomDecodeError(code, message, details=details, suggestions=suggestions) from exc

    checkpoint_manifest = payload.get("checkpointManifest")
    checkpoint_payload_path = payload.get("checkpointPayloadPath")
    roi_ijk = payload.get("roiIjk")
    encoding = payload.get("encoding", "packed-lsb")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    expected_full_slice_digests = payload.get("expectedFullSliceDigests")

    if not isinstance(checkpoint_manifest, dict):
        raise DicomDecodeError("INVALID_ARGUMENT", "checkpointManifest must be a JSON object.")
    if checkpoint_payload_path is not None and (
        not isinstance(checkpoint_payload_path, str) or not checkpoint_payload_path.strip()
    ):
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "checkpointPayloadPath must be null or a non-empty string.",
        )
    if allowed_root is not None and (not isinstance(allowed_root, str) or not allowed_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedRoot must be a non-empty string when provided.")
    if allowed_input_root is not None and (not isinstance(allowed_input_root, str) or not allowed_input_root.strip()):
        raise DicomDecodeError("INVALID_ARGUMENT", "allowedInputRoot must be a non-empty string when provided.")
    if expected_full_slice_digests is not None and not isinstance(expected_full_slice_digests, list):
        raise DicomDecodeError("INVALID_ARGUMENT", "expectedFullSliceDigests must be an array when provided.")

    return read_mask_checkpoint_roi(
        checkpoint_manifest=checkpoint_manifest,
        checkpoint_payload_path=checkpoint_payload_path,
        roi_ijk=roi_ijk,
        encoding=encoding,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        expected_full_slice_digests=expected_full_slice_digests,
        emit_stderr=emit_stderr,
    )
