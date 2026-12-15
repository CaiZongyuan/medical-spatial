"""Deterministic spatial volume computation engine (MS-27 / SP-01.a).

Implements Medical Spatial plan §8.1–8.3 & Decisions D03, D05, D07, T2:
- Read-only mmap access to immutable D05 8-slice Zstd binary mask checkpoints.
- Direct chunk-by-chunk popcount on row-packed LSB-first bitmaps without expanding
  full-volume uint8 arrays into memory; verifies every chunk's compressed &
  uncompressed SHA-256 and trailing row padding bits.
- Exact quantitative definition:
    voxelVolumeMm3 = abs(det(voxelToWorld[0:3, 0:3]))
    volumeMm3      = count(mask > 0) * voxelVolumeMm3
    volumeMl       = volumeMm3 / 1000.0
- Empty objects return exact 0 voxels / 0.0 mm^3 / 0.0 mL.
- Overlapping segments are measured strictly independently.
- Rejects non-regular, singular, unstandardized, or non-patient grids
  (SPATIAL_MISMATCH) and fractional / non-binary masks (UNSUPPORTED_FORMAT).
- Emits structured progress updates to stdout via callback while keeping all
  diagnostic logging strictly on stderr.
- Atomically stages validated JSON output (`spatial-volume-result.json`) into
  outputDir with verified SHA-256 and byteLength for Core CAS publish.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import math
import mmap
import os
import pathlib
import time
import zlib
from collections.abc import Callable
from typing import Any

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
)
from .geometry import (
    AFFINE_BOTTOM_ROW_EPSILON,
    AFFINE_SINGULARITY_EPSILON,
    SCHEMA_VERSION,
    GeometryValidationError,
    check_schema_version,
    validate_regular_grid,
)
from .mask_codec import (
    MaskCodecError,
    compute_empty_logical_mask_sha256,
    validate_mask_checkpoint_manifest,
)

SPATIAL_VOLUME_ALGORITHM_ID = "spatial.volume.binary-voxel-count"
SPATIAL_VOLUME_ALGORITHM_VERSION = "1.0.0"
SPATIAL_VOLUME_DEFINITION = (
    "count(mask > 0) * abs(det(voxelToWorld[0:3,0:3])) mm^3; mL = mm^3 / 1000"
)
SPATIAL_VOLUME_TOLERANCE_MM3 = 1e-6
STAGED_RESULT_FILENAME = "spatial-volume-result.json"
SUPPORTED_MASK_REPRESENTATIONS = frozenset({"d05-binary-checkpoint"})
GRID_ALIGNMENT_EPSILON = 1e-6
MAX_TEST_STEP_DELAY_MS = 2000
DEFAULT_WORKER_MAX_MEMORY_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB
DEFAULT_RESERVED_INTERACTIVE_BYTES = 512 * 1024 * 1024  # 512 MiB


def resolve_worker_memory_budget(
    raw_limits: Any,
) -> tuple[int, int, int, int]:
    """Return (budget_bytes, reserved_interactive_bytes, available_heavy_bytes, requested_batch_size)."""
    budget = DEFAULT_WORKER_MAX_MEMORY_BYTES
    reserved = DEFAULT_RESERVED_INTERACTIVE_BYTES
    requested_batch = 1

    env_max = os.environ.get("MS_WORKER_MAX_MEMORY_BYTES", "").strip()
    if env_max:
        try:
            parsed = int(env_max)
            if parsed > 0:
                budget = parsed
        except ValueError:
            pass

    env_res = os.environ.get("MS_WORKER_RESERVED_INTERACTIVE_BYTES", "").strip()
    if env_res:
        try:
            parsed = int(env_res)
            if parsed >= 0:
                reserved = parsed
        except ValueError:
            pass

    if isinstance(raw_limits, dict):
        raw_max = raw_limits.get("maxMemoryBytes")
        if _is_strict_int(raw_max) and raw_max > 0:
            budget = int(raw_max)
        raw_res = raw_limits.get("reservedInteractiveBytes")
        if _is_strict_int(raw_res) and raw_res >= 0:
            reserved = int(raw_res)
        raw_batch = raw_limits.get("chunkBatchSize")
        if _is_strict_int(raw_batch) and 1 <= raw_batch <= 256:
            requested_batch = int(raw_batch)

    available_heavy = max(0, budget - reserved)
    return budget, reserved, available_heavy, requested_batch


def cleanup_staging_temp_files(output_dir: pathlib.Path | None) -> int:
    """Remove any leftover .tmp staging files in output_dir on cancellation or abort."""
    if output_dir is None or not output_dir.exists():
        return 0
    removed = 0
    try:
        for entry in output_dir.iterdir():
            if entry.is_file() and (entry.name.endswith(".tmp") or entry.name == ".ms-cancel"):
                try:
                    entry.unlink()
                    removed += 1
                except OSError:
                    pass
    except OSError:
        pass
    return removed

# 256-entry lookup table mapping each byte value 0..255 to its set-bit count.
_POPCOUNT_LUT = np.unpackbits(
    np.arange(256, dtype=np.uint8)[:, None],
    axis=1,
).sum(axis=1, dtype=np.uint8)


class SpatialComputeError(Exception):
    """Structured path-redacted error for spatial computation operations."""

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
            f"Spatial compute operation failed with {code}.",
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


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(float(value))
    )


def _resolve_test_step_delay_ms() -> int:
    raw = os.environ.get("MS_SPATIAL_VOLUME_STEP_DELAY_MS")
    if raw is None or not raw.strip():
        return 0
    try:
        parsed = int(raw.strip())
    except ValueError:
        return 0
    return max(0, min(parsed, MAX_TEST_STEP_DELAY_MS))


def _validate_standardized_regular_grid(grid: Any) -> tuple[dict[str, Any], np.ndarray, float, float]:
    """Validate that grid is a standardized invertible regular patient-space LPS mm grid."""
    if not isinstance(grid, dict):
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "Volume measurement requires a standardized RegularGrid object.",
            details={"reason": "NON_REGULAR_GRID"},
            suggestions=["Standardize or resample the segmentation onto a regular patient LPS mm grid first."],
        )

    # Reject explicit non-regular / unstandardized grid markers before generic validation.
    grid_kind = grid.get("gridKind")
    if grid_kind is not None and grid_kind != "regular":
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            f"Volume measurement rejects non-regular gridKind '{grid_kind}'; standardize onto a regular grid first.",
            details={"reason": "NON_REGULAR_GRID", "gridKind": str(grid_kind)},
            suggestions=["Explicitly standardize or resample the non-regular grid before measuring volume."],
        )
    if grid.get("isRegular") is False or grid.get("irregularSlices") is True:
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "Volume measurement rejects irregular or variable-spacing grids; standardize onto a regular grid first.",
            details={"reason": "NON_REGULAR_GRID"},
            suggestions=["Explicitly resample onto a uniform regular grid before measuring volume."],
        )
    if grid.get("standardized") is False:
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "Volume measurement rejects unstandardized grids; standardize onto a regular grid first.",
            details={"reason": "UNSTANDARDIZED_GRID"},
            suggestions=["Explicitly standardize the grid before computing volume."],
        )

    # Check schemaVersion first (must preserve UNSUPPORTED_SCHEMA_VERSION).
    try:
        check_schema_version(grid)
    except GeometryValidationError as exc:
        raise SpatialComputeError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    # Explicitly check spatial reference for physical mm^3 / mL validity.
    spatial = grid.get("spatial")
    if not isinstance(spatial, dict) or spatial.get("kind") != "patient":
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "Volume measurement in mm^3/mL requires a patient LPS mm spatial reference.",
            details={
                "reason": "NON_PATIENT_SPATIAL_REFERENCE",
                "spatialKind": spatial.get("kind") if isinstance(spatial, dict) else None,
            },
            suggestions=["Provide a RegularGrid with spatial.kind='patient', coordinateSystem='LPS', unit='mm'."],
        )
    if spatial.get("coordinateSystem") != "LPS" or spatial.get("unit") != "mm":
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "Volume measurement requires patient spatial reference with coordinateSystem='LPS' and unit='mm'.",
            details={
                "reason": "UNSTANDARDIZED_SPATIAL_REFERENCE",
                "coordinateSystem": spatial.get("coordinateSystem"),
                "unit": spatial.get("unit"),
            },
        )

    # Explicitly inspect 4x4 affine matrix for finiteness, bottom row, and non-singularity.
    raw_affine = grid.get("voxelToWorld")
    if not isinstance(raw_affine, (list, tuple)) or len(raw_affine) != 16:
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld must be a 16-element finite row-major 4x4 affine matrix.",
            details={"reason": "INVALID_AFFINE"},
        )
    affine_vals: list[float] = []
    for item in raw_affine:
        if not _is_finite_number(item):
            raise SpatialComputeError(
                "SPATIAL_MISMATCH",
                "RegularGrid voxelToWorld contains non-finite entries.",
                details={"reason": "NON_FINITE_AFFINE"},
            )
        affine_vals.append(float(item))
    mat = np.asarray(affine_vals, dtype=np.float64).reshape((4, 4))
    bottom = mat[3, :]
    if (
        abs(bottom[0]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(bottom[1]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(bottom[2]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(bottom[3] - 1.0) > AFFINE_BOTTOM_ROW_EPSILON
    ):
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld bottom row must be [0, 0, 0, 1] (non-affine transform rejected).",
            details={"reason": "NON_AFFINE_GRID"},
        )

    det = float(np.linalg.det(mat[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld 3x3 linear block is singular (|det| <= 1e-12); cannot compute physical volume.",
            details={
                "reason": "SINGULAR_AFFINE",
                "determinant": det if math.isfinite(det) else None,
            },
            suggestions=["Provide an invertible regular grid affine with |det(A_3x3)| > 1e-12."],
        )

    try:
        validated = validate_regular_grid(grid)
    except GeometryValidationError as exc:
        code = "UNSUPPORTED_SCHEMA_VERSION" if exc.code == "UNSUPPORTED_SCHEMA_VERSION" else "SPATIAL_MISMATCH"
        raise SpatialComputeError(
            code,
            exc.message,
            details={**(exc.details or {}), "reason": "INVALID_REGULAR_GRID"},
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    voxel_volume_mm3 = abs(det)
    return validated, mat, _norm_zero(det), voxel_volume_mm3


def _assert_segment_grid_matches(
    request_grid: dict[str, Any],
    request_affine: np.ndarray,
    segment_manifest: dict[str, Any],
    segment_id: str,
) -> None:
    seg_grid = segment_manifest.get("referenceGrid")
    if not isinstance(seg_grid, dict):
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            f"Segment '{segment_id}' checkpoint manifest is missing referenceGrid.",
            details={"reason": "SEGMENT_GRID_MISSING", "segmentId": segment_id},
        )

    seg_validated, seg_affine, _, _ = _validate_standardized_regular_grid(seg_grid)

    if seg_validated["spatial"].get("frameId") != request_grid["spatial"].get("frameId"):
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            f"Segment '{segment_id}' frameId does not match segmentation grid frameId.",
            details={"reason": "SEGMENT_FRAME_MISMATCH", "segmentId": segment_id},
        )
    if seg_validated["dimensionsXYZ"] != request_grid["dimensionsXYZ"]:
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            f"Segment '{segment_id}' dimensionsXYZ do not match segmentation grid dimensionsXYZ.",
            details={
                "reason": "SEGMENT_DIMENSIONS_MISMATCH",
                "segmentId": segment_id,
                "expectedDimensionsXYZ": request_grid["dimensionsXYZ"],
                "actualDimensionsXYZ": seg_validated["dimensionsXYZ"],
            },
        )
    max_affine_diff = float(np.max(np.abs(seg_affine - request_affine)))
    if max_affine_diff > GRID_ALIGNMENT_EPSILON:
        raise SpatialComputeError(
            "SPATIAL_MISMATCH",
            f"Segment '{segment_id}' affine voxelToWorld deviates from segmentation grid by {max_affine_diff:.3e}.",
            details={
                "reason": "SEGMENT_AFFINE_MISMATCH",
                "segmentId": segment_id,
                "maxAffineDiff": max_affine_diff,
            },
        )


def _validate_binary_mask_representation(
    *,
    top_segmentation_type: Any,
    seg_entry: dict[str, Any],
    manifest: dict[str, Any],
    segment_id: str,
) -> None:
    if not isinstance(top_segmentation_type, str) or top_segmentation_type != "BINARY":
        raise SpatialComputeError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported segmentationType '{top_segmentation_type}'; spatial.volume only supports BINARY masks.",
            details={
                "reason": "UNSUPPORTED_SEGMENTATION_TYPE",
                "segmentationType": top_segmentation_type if isinstance(top_segmentation_type, str) else None,
            },
            suggestions=["Convert or threshold fractional/probability masks explicitly into a BINARY segmentation before computing volume."],
        )

    seg_type = seg_entry.get("segmentationType", "BINARY")
    if not isinstance(seg_type, str) or seg_type != "BINARY":
        raise SpatialComputeError(
            "UNSUPPORTED_FORMAT",
            f"Segment '{segment_id}' has unsupported segmentationType '{seg_type}'; only BINARY masks are supported.",
            details={
                "reason": "UNSUPPORTED_SEGMENTATION_TYPE",
                "segmentId": segment_id,
                "segmentationType": seg_type if isinstance(seg_type, str) else None,
            },
            suggestions=["Use an explicit threshold or weighting algorithm for fractional masks."],
        )

    mask_rep = seg_entry.get("maskRepresentation")
    if mask_rep is not None and (
        not isinstance(mask_rep, str) or mask_rep not in SUPPORTED_MASK_REPRESENTATIONS
    ):
        raise SpatialComputeError(
            "UNSUPPORTED_FORMAT",
            f"Segment '{segment_id}' uses unsupported maskRepresentation '{mask_rep}'.",
            details={
                "reason": "UNSUPPORTED_MASK_REPRESENTATION",
                "segmentId": segment_id,
                "maskRepresentation": mask_rep if isinstance(mask_rep, str) else None,
            },
        )

    # Guard against fractional / floating-point checkpoint manifest annotations.
    manifest_seg_type = manifest.get("segmentationType")
    if manifest_seg_type is not None and manifest_seg_type != "BINARY":
        raise SpatialComputeError(
            "UNSUPPORTED_FORMAT",
            f"Segment '{segment_id}' checkpoint manifest declares non-binary segmentationType '{manifest_seg_type}'.",
            details={
                "reason": "UNSUPPORTED_SEGMENTATION_TYPE",
                "segmentId": segment_id,
                "segmentationType": str(manifest_seg_type),
            },
        )
    manifest_value_type = manifest.get("valueType")
    if manifest_value_type is not None and manifest_value_type != "binary":
        raise SpatialComputeError(
            "UNSUPPORTED_FORMAT",
            f"Segment '{segment_id}' checkpoint manifest declares unsupported valueType '{manifest_value_type}'.",
            details={
                "reason": "UNSUPPORTED_MASK_VALUE_TYPE",
                "segmentId": segment_id,
                "valueType": str(manifest_value_type),
            },
        )


def _decompress_and_verify_chunk(
    comp_bytes: bytes,
    entry: dict[str, Any],
    *,
    codec: str,
    zstd_decompressor: zstd.ZstdDecompressor | None,
    segment_id: str,
) -> bytes:
    """Verify compressed SHA-256, decompress chunk, and verify uncompressed length & SHA-256."""
    chunk_index = entry["chunkIndex"]
    expected_comp_len = int(entry["compressedByteLength"])
    expected_uncomp_len = int(entry["uncompressedByteLength"])

    if len(comp_bytes) != expected_comp_len:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' chunk {chunk_index} compressed slice is truncated.",
            details={
                "reason": "TRUNCATED_CHUNK",
                "segmentId": segment_id,
                "chunkIndex": chunk_index,
            },
        )

    if hashlib.sha256(comp_bytes).hexdigest() != entry["compressedSha256"]:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' chunk {chunk_index} compressed SHA-256 verification failed.",
            details={
                "reason": "COMPRESSED_CHECKSUM_MISMATCH",
                "segmentId": segment_id,
                "chunkIndex": chunk_index,
            },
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
                raise SpatialComputeError(
                    "CORRUPT_ASSET",
                    f"Segment '{segment_id}' chunk {chunk_index} zlib stream exceeded expected length {expected_uncomp_len}.",
                    details={
                        "reason": "UNCOMPRESSED_LENGTH_MISMATCH",
                        "segmentId": segment_id,
                        "chunkIndex": chunk_index,
                    },
                )
    except SpatialComputeError:
        raise
    except Exception as exc:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Failed to decompress segment '{segment_id}' chunk {chunk_index} with codec '{codec}'.",
            details={
                "reason": "DECOMPRESSION_FAILED",
                "segmentId": segment_id,
                "chunkIndex": chunk_index,
                "codec": codec,
                "errorType": type(exc).__name__,
            },
        ) from exc

    if len(raw_bytes) != expected_uncomp_len:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' chunk {chunk_index} decompressed length {len(raw_bytes)} does not match expected {expected_uncomp_len}.",
            details={
                "reason": "UNCOMPRESSED_LENGTH_MISMATCH",
                "segmentId": segment_id,
                "chunkIndex": chunk_index,
            },
        )

    if hashlib.sha256(raw_bytes).hexdigest() != entry["uncompressedSha256"]:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' chunk {chunk_index} uncompressed SHA-256 verification failed.",
            details={
                "reason": "UNCOMPRESSED_CHECKSUM_MISMATCH",
                "segmentId": segment_id,
                "chunkIndex": chunk_index,
            },
        )

    return raw_bytes


def _count_segment_voxels_readonly_mmap(
    *,
    manifest: dict[str, Any],
    checkpoint_path: pathlib.Path | None,
    segment_id: str,
    nx: int,
    ny: int,
    nz: int,
    is_cancelled: Callable[[], bool] | None = None,
    available_heavy_bytes: int | None = None,
    budget_bytes: int | None = None,
    reserved_interactive_bytes: int | None = None,
    requested_batch_size: int = 1,
    emit_stderr: Callable[[str], None] | None = None,
) -> tuple[int, list[int] | None, bool]:
    """Count set bits directly on verified D05 Zstd chunks via read-only mmap."""
    if is_cancelled is not None and is_cancelled():
        raise SpatialComputeError(
            "CANCELLED",
            f"spatial.volume was cancelled before processing segment '{segment_id}'.",
            details={"reason": "CANCELLED_AT_SEGMENT_BOUNDARY", "segmentId": segment_id},
            retryable=False,
        )
    if manifest.get("empty") is True:
        try:
            validate_mask_checkpoint_manifest(manifest, 0)
        except MaskCodecError as exc:
            raise SpatialComputeError(
                exc.code,
                exc.message,
                details={**(exc.details or {}), "segmentId": segment_id},
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

        expected_empty_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        if manifest.get("logicalMaskSha256") != expected_empty_sha:
            raise SpatialComputeError(
                "CORRUPT_ASSET",
                f"Empty segment '{segment_id}' logicalMaskSha256 does not match canonical empty mask digest.",
                details={"reason": "LOGICAL_DIGEST_MISMATCH", "segmentId": segment_id},
            )
        if checkpoint_path is not None and checkpoint_path.exists():
            if checkpoint_path.stat().st_size != 0:
                raise SpatialComputeError(
                    "CORRUPT_ASSET",
                    f"Empty segment '{segment_id}' references a non-empty checkpoint payload.",
                    details={"reason": "INCONSISTENT_EMPTY_MANIFEST", "segmentId": segment_id},
                )
        return 0, None, True

    if checkpoint_path is None:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Non-empty segment '{segment_id}' is missing checkpointPayloadPath.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD", "segmentId": segment_id},
        )
    if not checkpoint_path.is_file():
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Checkpoint payload file for segment '{segment_id}' does not exist.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD", "segmentId": segment_id},
        )

    file_size = checkpoint_path.stat().st_size
    if file_size == 0:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Non-empty segment '{segment_id}' has a zero-byte checkpoint payload file.",
            details={"reason": "TRUNCATED_PAYLOAD", "segmentId": segment_id},
        )

    try:
        info = validate_mask_checkpoint_manifest(manifest, file_size)
    except MaskCodecError as exc:
        raise SpatialComputeError(
            exc.code,
            exc.message,
            details={**(exc.details or {}), "segmentId": segment_id},
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    lx = int(info["lx"])
    ly = int(info["ly"])
    row_stride_bytes = int(info["row_stride_bytes"])
    codec = str(info["codec"])
    chunks: list[dict[str, Any]] = info["chunks"]
    bbox_ijk = list(info["bbox"]) if info["bbox"] is not None else None
    zstd_decompressor = zstd.ZstdDecompressor() if codec == "zstd" else None

    valid_tail_bits = lx % 8
    tail_invalid_mask = (
        np.uint8((~((1 << valid_tail_bits) - 1)) & 0xFF)
        if valid_tail_bits != 0
        else np.uint8(0)
    )

    # Pre-allocation resource budget check (shrink chunk batch size first; fail BEFORE allocating if still over budget)
    if available_heavy_bytes is not None and chunks:
        max_chunk_uncomp = max(int(c["uncompressedByteLength"]) for c in chunks)
        max_chunk_comp = max(int(c["compressedByteLength"]) for c in chunks)
        per_chunk_working_bytes = max_chunk_comp + max_chunk_uncomp * 2
        effective_batch = max(1, requested_batch_size)
        if per_chunk_working_bytes * effective_batch > available_heavy_bytes:
            shrunk = max(1, available_heavy_bytes // max(1, per_chunk_working_bytes))
            if shrunk < effective_batch and emit_stderr is not None:
                emit_stderr(
                    f"[spatial-worker] spatial.volume shrinking chunk batch from {effective_batch} to {shrunk} "
                    f"for segment={segment_id} to stay within heavy budget {available_heavy_bytes}B"
                )
            effective_batch = shrunk
        estimated_bytes = per_chunk_working_bytes * effective_batch
        if estimated_bytes > available_heavy_bytes:
            raise SpatialComputeError(
                "LIMIT_EXCEEDED",
                (
                    f"Pre-allocation budget exceeded for segment '{segment_id}': "
                    f"estimated {estimated_bytes} bytes exceeds available heavy budget {available_heavy_bytes} bytes."
                ),
                details={
                    "reason": "RESOURCE_BUDGET_EXCEEDED",
                    "segmentId": segment_id,
                    "estimatedBytes": estimated_bytes,
                    "budgetBytes": budget_bytes,
                    "reservedInteractiveBytes": reserved_interactive_bytes,
                    "availableHeavyBytes": available_heavy_bytes,
                    "effectiveBatchSize": effective_batch,
                },
                retryable=False,
                suggestions=[
                    "Narrow segmentIds to a smaller subset of segments.",
                    "Increase worker memory budget (maxMemoryBytes) or reduce reservedInteractiveBytes.",
                ],
            )

    voxel_count = 0
    with open(checkpoint_path, "rb") as handle:
        with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            for chunk_entry in chunks:
                if is_cancelled is not None and is_cancelled():
                    raise SpatialComputeError(
                        "CANCELLED",
                        f"spatial.volume was cancelled at chunk {chunk_entry['chunkIndex']} of segment '{segment_id}'.",
                        details={
                            "reason": "CANCELLED_AT_CHUNK_BOUNDARY",
                            "segmentId": segment_id,
                            "chunkIndex": chunk_entry["chunkIndex"],
                        },
                        retryable=False,
                    )
                offset = int(chunk_entry["byteOffset"])
                comp_len = int(chunk_entry["compressedByteLength"])
                comp_bytes = mm[offset : offset + comp_len]
                raw_chunk = _decompress_and_verify_chunk(
                    comp_bytes,
                    chunk_entry,
                    codec=codec,
                    zstd_decompressor=zstd_decompressor,
                    segment_id=segment_id,
                )

                chunk_depth = int(chunk_entry["localZEnd"]) - int(chunk_entry["localZStart"])
                packed = np.frombuffer(raw_chunk, dtype=np.uint8).reshape(
                    (chunk_depth, ly, row_stride_bytes)
                )
                if valid_tail_bits != 0:
                    if np.any(packed[:, :, -1] & tail_invalid_mask):
                        raise SpatialComputeError(
                            "CORRUPT_ASSET",
                            f"Segment '{segment_id}' chunk {chunk_entry['chunkIndex']} contains non-zero trailing row padding bits.",
                            details={
                                "reason": "INVALID_ROW_PADDING_BITS",
                                "segmentId": segment_id,
                                "chunkIndex": chunk_entry["chunkIndex"],
                            },
                        )

                voxel_count += int(_POPCOUNT_LUT[packed].sum(dtype=np.int64))

    declared_voxels = manifest.get("voxelCount")
    if _is_strict_int(declared_voxels) and declared_voxels != voxel_count:
        raise SpatialComputeError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' counted {voxel_count} set bits, disagreeing with manifest voxelCount {declared_voxels}.",
            details={
                "reason": "VOXEL_COUNT_MISMATCH",
                "segmentId": segment_id,
                "countedVoxels": voxel_count,
                "declaredVoxels": declared_voxels,
            },
        )

    return voxel_count, bbox_ijk, voxel_count == 0


def run_spatial_volume_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute spatial.volume over pinned read-only D05 mask checkpoints."""

    def _log(line: str) -> None:
        if emit_stderr is not None:
            emit_stderr(line)

    def _progress(pct: int, phase: str, message: str) -> None:
        if emit_progress is not None:
            emit_progress(max(0, min(100, int(pct))), phase, message)

    if not isinstance(raw_payload, dict):
        raise SpatialComputeError(
            "INVALID_ARGUMENT",
            "spatial.volume payload must be a JSON object.",
        )

    try:
        check_schema_version(raw_payload)
    except GeometryValidationError as exc:
        raise SpatialComputeError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    source_seg = raw_payload.get("sourceSegmentation")
    if (
        not isinstance(source_seg, dict)
        or not isinstance(source_seg.get("id"), str)
        or not source_seg["id"].strip()
        or not _is_strict_int(source_seg.get("revision"))
        or source_seg["revision"] < 1
    ):
        raise SpatialComputeError(
            "INVALID_ARGUMENT",
            "spatial.volume requires sourceSegmentation { id, revision >= 1 }.",
            details={"field": "sourceSegmentation"},
        )
    source_seg_ref = {
        "id": sanitize_public_text(source_seg["id"].strip(), "segmentation"),
        "revision": int(source_seg["revision"]),
    }

    # 1. Validate standardized invertible regular patient LPS mm grid.
    validated_grid, affine_4x4, det, voxel_volume_mm3 = _validate_standardized_regular_grid(
        raw_payload.get("grid")
    )
    nx, ny, nz = (
        int(validated_grid["dimensionsXYZ"][0]),
        int(validated_grid["dimensionsXYZ"][1]),
        int(validated_grid["dimensionsXYZ"][2]),
    )

    # 2. Validate binary segmentation type BEFORE touching files.
    top_seg_type = raw_payload.get("segmentationType")
    segments_in = raw_payload.get("segments")
    if not isinstance(segments_in, list) or len(segments_in) == 0:
        raise SpatialComputeError(
            "INVALID_ARGUMENT",
            "spatial.volume requires a non-empty segments list.",
            details={"field": "segments"},
        )
    if len(segments_in) > 256:
        raise SpatialComputeError(
            "LIMIT_EXCEEDED",
            f"spatial.volume received {len(segments_in)} segments, exceeding maximum of 256.",
            details={"segmentCount": len(segments_in), "maxSegments": 256},
        )

    if not isinstance(top_seg_type, str) or top_seg_type != "BINARY":
        raise SpatialComputeError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported segmentationType '{top_seg_type}'; spatial.volume only supports BINARY masks.",
            details={
                "reason": "UNSUPPORTED_SEGMENTATION_TYPE",
                "segmentationType": top_seg_type if isinstance(top_seg_type, str) else None,
            },
            suggestions=["Convert fractional or non-binary masks into explicit BINARY masks before calling spatial.volume."],
        )

    # 3. Validate sandboxed outputDir and optional root boundaries.
    allowed_root = raw_payload.get("allowedRoot")
    allowed_input_root = raw_payload.get("allowedInputRoot")
    allowed_output_root = raw_payload.get("allowedOutputRoot")

    output_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_output_root, str) and allowed_output_root.strip():
        output_extra_roots.append(("allowedOutputRoot", allowed_output_root.strip()))

    input_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_input_root, str) and allowed_input_root.strip():
        input_extra_roots.append(("allowedInputRoot", allowed_input_root.strip()))

    raw_output_dir = raw_payload.get("outputDir")
    if not isinstance(raw_output_dir, str) or not raw_output_dir.strip():
        raise SpatialComputeError(
            "INVALID_ARGUMENT",
            "spatial.volume requires a non-empty outputDir.",
            details={"field": "outputDir"},
        )
    try:
        output_dir = _resolve_authorized_path(
            raw_output_dir,
            allowed_root=allowed_root,
            label="outputDir",
            extra_roots=output_extra_roots,
        )
    except DicomDecodeError as exc:
        raise SpatialComputeError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    total_segments = len(segments_in)
    step_delay_ms = _resolve_test_step_delay_ms()
    budget_bytes, reserved_interactive_bytes, available_heavy_bytes, requested_batch_size = (
        resolve_worker_memory_budget(raw_payload.get("limits"))
    )
    _log(
        f"[spatial-worker] spatial.volume start seg={source_seg_ref['id']}@{source_seg_ref['revision']} "
        f"segments={total_segments} det={det:.12g} voxelVolumeMm3={voxel_volume_mm3:.12g}"
    )
    _progress(
        0,
        "initializing",
        f"Validated regular grid ({nx}x{ny}x{nz}); measuring {total_segments} segment(s) independently.",
    )

    seen_segment_ids: set[str] = set()
    segment_results: list[dict[str, Any]] = []

    for idx, seg_entry in enumerate(segments_in):
        if not isinstance(seg_entry, dict):
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment entry at index {idx} must be a JSON object.",
                details={"index": idx},
            )

        segment_id = seg_entry.get("segmentId")
        if not isinstance(segment_id, str) or not segment_id.strip():
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment entry at index {idx} is missing a valid segmentId.",
                details={"index": idx, "field": "segmentId"},
            )
        segment_id = sanitize_public_text(segment_id.strip(), f"seg-{idx + 1}")
        if segment_id in seen_segment_ids:
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Duplicate segmentId '{segment_id}' in spatial.volume request.",
                details={"segmentId": segment_id},
            )
        seen_segment_ids.add(segment_id)

        segment_number = seg_entry.get("segmentNumber")
        if not _is_strict_int(segment_number) or segment_number < 1:
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment '{segment_id}' must specify a positive integer segmentNumber.",
                details={"segmentId": segment_id, "field": "segmentNumber"},
            )

        raw_label = seg_entry.get("label")
        if not isinstance(raw_label, str) or not raw_label.strip():
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment '{segment_id}' must specify a non-empty label.",
                details={"segmentId": segment_id, "field": "label"},
            )
        label = sanitize_public_text(raw_label.strip(), f"Segment_{segment_number}")

        manifest = seg_entry.get("checkpointManifest")
        if not isinstance(manifest, dict):
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment '{segment_id}' is missing checkpointManifest.",
                details={"segmentId": segment_id, "field": "checkpointManifest"},
            )

        _validate_binary_mask_representation(
            top_segmentation_type=top_seg_type,
            seg_entry=seg_entry,
            manifest=manifest,
            segment_id=segment_id,
        )
        _assert_segment_grid_matches(validated_grid, affine_4x4, manifest, segment_id)

        source_logical_sha = seg_entry.get("sourceLogicalMaskSha256")
        if not isinstance(source_logical_sha, str) or len(source_logical_sha) != 64:
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment '{segment_id}' is missing a valid 64-char sourceLogicalMaskSha256.",
                details={"segmentId": segment_id, "field": "sourceLogicalMaskSha256"},
            )
        if manifest.get("logicalMaskSha256") != source_logical_sha:
            raise SpatialComputeError(
                "CORRUPT_ASSET",
                f"Segment '{segment_id}' checkpoint manifest logicalMaskSha256 disagrees with sourceLogicalMaskSha256.",
                details={"reason": "LOGICAL_DIGEST_MISMATCH", "segmentId": segment_id},
            )

        raw_ckpt_path = seg_entry.get("checkpointPayloadPath")
        ckpt_path: pathlib.Path | None = None
        if raw_ckpt_path is not None:
            if not isinstance(raw_ckpt_path, str) or not raw_ckpt_path.strip():
                raise SpatialComputeError(
                    "INVALID_ARGUMENT",
                    f"Segment '{segment_id}' checkpointPayloadPath must be null or a non-empty string.",
                    details={"segmentId": segment_id, "field": "checkpointPayloadPath"},
                )
            try:
                ckpt_path = _resolve_authorized_path(
                    raw_ckpt_path,
                    allowed_root=allowed_root,
                    label="checkpointPayloadPath",
                    extra_roots=input_extra_roots,
                )
            except DicomDecodeError as exc:
                raise SpatialComputeError(
                    exc.code,
                    exc.message,
                    details={**(exc.details or {}), "segmentId": segment_id},
                    retryable=exc.retryable,
                    suggestions=exc.suggestions,
                ) from exc

        ckpt_asset_id = seg_entry.get("checkpointAssetId")
        if ckpt_asset_id is not None and (
            not isinstance(ckpt_asset_id, str) or not ckpt_asset_id.strip()
        ):
            raise SpatialComputeError(
                "INVALID_ARGUMENT",
                f"Segment '{segment_id}' checkpointAssetId must be null or a non-empty string.",
                details={"segmentId": segment_id, "field": "checkpointAssetId"},
            )

        if is_cancelled is not None and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise SpatialComputeError(
                "CANCELLED",
                "spatial.volume was cancelled before measuring next segment.",
                details={"reason": "CANCELLED_AT_SEGMENT_BOUNDARY", "segmentId": segment_id},
                retryable=False,
            )

        if step_delay_ms > 0:
            time.sleep(step_delay_ms / 1000.0)
            if is_cancelled is not None and is_cancelled():
                cleanup_staging_temp_files(output_dir)
                raise SpatialComputeError(
                    "CANCELLED",
                    "spatial.volume was cancelled before decoding segment checkpoint.",
                    details={"reason": "CANCELLED_AT_SEGMENT_BOUNDARY", "segmentId": segment_id},
                    retryable=False,
                )

        try:
            voxel_count, bbox_ijk, is_empty = _count_segment_voxels_readonly_mmap(
                manifest=manifest,
                checkpoint_path=ckpt_path,
                segment_id=segment_id,
                nx=nx,
                ny=ny,
                nz=nz,
                is_cancelled=is_cancelled,
                available_heavy_bytes=available_heavy_bytes,
                budget_bytes=budget_bytes,
                reserved_interactive_bytes=reserved_interactive_bytes,
                requested_batch_size=requested_batch_size,
                emit_stderr=emit_stderr,
            )
        except SpatialComputeError as exc:
            if exc.code == "CANCELLED":
                cleanup_staging_temp_files(output_dir)
            raise

        volume_mm3 = _norm_zero(float(voxel_count) * voxel_volume_mm3)
        volume_ml = _norm_zero(volume_mm3 / 1000.0)

        segment_results.append(
            {
                "segmentId": segment_id,
                "segmentNumber": int(segment_number),
                "label": label,
                "voxelCount": int(voxel_count),
                "voxelVolumeMm3": float(voxel_volume_mm3),
                "affineDeterminant": float(det),
                "volumeMm3": float(volume_mm3),
                "volumeMl": float(volume_ml),
                "bboxIjk": bbox_ijk,
                "isEmpty": bool(is_empty),
                "sourceCheckpointAssetId": ckpt_asset_id.strip() if isinstance(ckpt_asset_id, str) else None,
                "sourceLogicalMaskSha256": source_logical_sha,
            }
        )

        pct = int(round(((idx + 1) / total_segments) * 90))
        _log(
            f"[spatial-worker] spatial.volume segment {idx + 1}/{total_segments} "
            f"id={segment_id} voxels={voxel_count} volumeMm3={volume_mm3:.6f} volumeMl={volume_ml:.6f}"
        )
        _progress(
            pct,
            "measuring",
            f"Measured segment {idx + 1}/{total_segments} ({label}): {voxel_count} voxels ({volume_ml:.6f} mL).",
        )

    computed_at = (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )

    staged_document = {
        "schemaVersion": SCHEMA_VERSION,
        "measurementKind": "spatial.volume",
        "sourceSegmentation": source_seg_ref,
        "grid": validated_grid,
        "algorithmId": SPATIAL_VOLUME_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_VOLUME_ALGORITHM_VERSION,
        "definition": SPATIAL_VOLUME_DEFINITION,
        "toleranceMm3": SPATIAL_VOLUME_TOLERANCE_MM3,
        "overlapPolicy": "independent-per-segment",
        "affineDeterminant": float(det),
        "voxelVolumeMm3": float(voxel_volume_mm3),
        "segments": segment_results,
        "totalMeasuredSegments": len(segment_results),
        "computedAt": computed_at,
    }

    if is_cancelled is not None and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise SpatialComputeError(
            "CANCELLED",
            "spatial.volume was cancelled before staging output.",
            details={"reason": "CANCELLED_BEFORE_STAGE"},
            retryable=False,
        )

    _progress(95, "staging", "Staging verified spatial.volume result JSON.")
    output_dir.mkdir(parents=True, exist_ok=True)
    staged_bytes = (
        json.dumps(staged_document, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        + "\n"
    ).encode("utf-8")
    staged_sha256 = hashlib.sha256(staged_bytes).hexdigest()
    staged_path = output_dir / STAGED_RESULT_FILENAME
    try:
        _atomic_write_bytes(staged_path, staged_bytes)
    except OSError as exc:
        raise SpatialComputeError(
            "WORKER_FAILED",
            "Failed to write staged spatial.volume result JSON.",
            details={"osError": type(exc).__name__},
            retryable=True,
        ) from exc

    _progress(
        100,
        "staged",
        f"Staged spatial.volume result for {len(segment_results)} segment(s).",
    )
    _log(
        f"[spatial-worker] spatial.volume completed seg={source_seg_ref['id']}@{source_seg_ref['revision']} "
        f"segments={len(segment_results)} sha256={staged_sha256[:12]}"
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "algorithmId": SPATIAL_VOLUME_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_VOLUME_ALGORITHM_VERSION,
        "definition": SPATIAL_VOLUME_DEFINITION,
        "toleranceMm3": SPATIAL_VOLUME_TOLERANCE_MM3,
        "overlapPolicy": "independent-per-segment",
        "affineDeterminant": float(det),
        "voxelVolumeMm3": float(voxel_volume_mm3),
        "segments": segment_results,
        "totalMeasuredSegments": len(segment_results),
        "computedAt": computed_at,
        "stagedResultFileName": STAGED_RESULT_FILENAME,
        "stagedResultSha256": staged_sha256,
        "stagedResultByteLength": len(staged_bytes),
    }
