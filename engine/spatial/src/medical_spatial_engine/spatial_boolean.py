"""Deterministic binary segmentation boolean set operations & 3D connected components (MS-49 / SP-02.b).

Implements Medical Spatial plan §7.1, §8.1–8.3 & Decisions D03, D05, D07, T2:
- `segmentation.boolean`: exact union (A ∪ B), intersect (A ∩ B), and ordered
  asymmetric subtract (A \\ B) on two pinned BINARY segmentations sharing identical
  patient spatial frame and regular sampling grid.
  - Strict grid & frame equality check (frameId, dimensionsXYZ, storageOrder,
    origin <= 1e-4 mm, affine element <= 1e-4, 8 voxel-center corners <= 1e-3 mm)
    reporting structured gridDiff on SPATIAL_MISMATCH.
  - Read-only mmap access to immutable D05 Zstd checkpoints; zero mutation of inputs.
  - Stages bit-exact D05 Zstd checkpoint for the resulting segment (or metadata-only
    empty checkpoint when voxelCount == 0).
- `segmentation.components`: exact 3D connected component labeling supporting ALL
  THREE explicit neighborhood definitions:
  - `6-face`: Manhattan distance == 1 (dx^2 + dy^2 + dz^2 == 1) via SimpleITK
    ConnectedComponent(fullyConnected=False).
  - `18-edge`: face + edge neighbors (1 <= dx^2 + dy^2 + dz^2 <= 2; corner-only
    excluded) via SimpleITK 6-connectivity followed by exact 6-direction vectorized
    NumPy edge-neighbor Disjoint Set Union.
  - `26-corner`: Chebyshev distance == 1 (max(|dx|,|dy|,|dz|) == 1) via SimpleITK
    ConnectedComponent(fullyConnected=True).
  - Deterministic ordering: voxelCount DESC, then bboxIjk lexicographically.
  - Per-component voxelCount, volumeMm3, volumeMl, bboxIjk, centroidIjk, centroidLPS,
    touchesBoundary, componentMaskSha256 (canonical D05 logical digest), and
    guaranteed-interior clickable anchorVoxelIjk / anchorLPS.
  - Optional single-component extraction into a staged D05 Zstd checkpoint ready
    for atomic draft promotion.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import mmap
import pathlib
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
from .geometry import SCHEMA_VERSION
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MASK_CHECKPOINT_ENCODING_VERSION,
    MASK_CHECKPOINT_SCHEMA_VERSION,
    MaskCheckpointReader,
    MaskCodecError,
    compute_empty_logical_mask_sha256,
)
from .seg_import import (
    compute_canonical_slice_digest,
    compute_object_digest_sha256,
)
from .spatial_compute import (
    SpatialComputeError,
    _validate_standardized_regular_grid,
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)

SEGMENTATION_BOOLEAN_ALGORITHM_ID = "segmentation.boolean.binary-set-op"
SEGMENTATION_BOOLEAN_ALGORITHM_VERSION = "1.0.0"

SEGMENTATION_COMPONENTS_ALGORITHM_ID = "segmentation.components.connected-labeling"
SEGMENTATION_COMPONENTS_ALGORITHM_VERSION = "1.0.0"

BOOLEAN_GRID_ORIGIN_TOLERANCE_MM = 1e-4
BOOLEAN_GRID_CORNER_TOLERANCE_MM = 1e-3

SUPPORTED_BOOLEAN_OPS = frozenset({"union", "intersect", "subtract"})
SUPPORTED_CONNECTIVITY_RULES = frozenset({"6-face", "18-edge", "26-corner"})

CONNECTIVITY_RULE_DESCRIPTIONS: dict[str, str] = {
    "6-face": "6-face connectivity: voxels sharing a face (Manhattan distance == 1; dx^2 + dy^2 + dz^2 == 1).",
    "18-edge": "18-edge connectivity: voxels sharing a face or edge (1 <= dx^2 + dy^2 + dz^2 <= 2; corner-only excluded).",
    "26-corner": "26-corner connectivity: voxels sharing a face, edge, or corner (Chebyshev distance == 1; max(|dx|,|dy|,|dz|) == 1).",
}

STAGED_COMPONENTS_REPORT_FILENAME = "segmentation-components-result.json"


class SpatialBooleanError(Exception):
    """Structured path-redacted error for boolean set & connected component operations."""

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
            f"Spatial boolean operation failed with {code}.",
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


def _round_coord(value: float) -> float:
    return _norm_zero(round(float(value), 6))


def _round_volume(value: float) -> float:
    """Preserve exact finite float volume precision without underflowing micro-CT volumes to 0."""
    return _norm_zero(float(value))


def _check_memory_budget_or_raise(
    estimated_bytes: int,
    raw_limits: Any,
    *,
    context_label: str,
    extra_details: dict[str, Any] | None = None,
    suggestions: list[str] | None = None,
) -> None:
    """Enforce heavy-worker memory budget BEFORE allocating 3D buffers (plan §8.3)."""
    budget_bytes, reserved_bytes, available_heavy, _batch = resolve_worker_memory_budget(raw_limits)
    if estimated_bytes > available_heavy:
        raise SpatialBooleanError(
            "LIMIT_EXCEEDED",
            (
                f"{context_label} estimated {estimated_bytes} bytes exceeds available heavy worker "
                f"budget of {available_heavy} bytes (total={budget_bytes}, reservedInteractive={reserved_bytes})."
            ),
            retryable=False,
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": int(estimated_bytes),
                "budgetBytes": int(budget_bytes),
                "reservedInteractiveBytes": int(reserved_bytes),
                "availableHeavyBytes": int(available_heavy),
                **(extra_details or {}),
            },
            suggestions=suggestions
            or [
                "Increase worker memory budget (maxMemoryBytes) or reduce reservedInteractiveBytes.",
                "Crop or narrow the segmentation region before running heavy 3D operations.",
            ],
        )


def _sha256_hex(data: bytes | memoryview) -> str:
    return hashlib.sha256(data).hexdigest()


def _empty_slice_token(nx: int, ny: int) -> str:
    return hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()


def _logical_sha_from_slice_digests(nx: int, ny: int, nz: int, slice_digests: list[str]) -> str:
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


def _classify_overlap_relation(ov_count: int, cnt_a: int, cnt_b: int) -> str:
    if ov_count == 0:
        return "disjoint"
    if ov_count == cnt_a and ov_count == cnt_b:
        return "identical"
    if ov_count == cnt_b:
        return "a_contains_b"
    if ov_count == cnt_a:
        return "b_contains_a"
    return "partial_overlap"


def _validate_grid_or_raise(grid: Any) -> tuple[dict[str, Any], np.ndarray, float, float]:
    try:
        return _validate_standardized_regular_grid(grid)
    except SpatialComputeError as exc:
        raise SpatialBooleanError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def compare_regular_grids(
    left_grid: Any,
    right_grid: Any,
    *,
    origin_tol_mm: float = BOOLEAN_GRID_ORIGIN_TOLERANCE_MM,
    corner_tol_mm: float = BOOLEAN_GRID_CORNER_TOLERANCE_MM,
) -> tuple[dict[str, Any], np.ndarray, float, float]:
    """Strictly verify left and right RegularGrids share identical frame and sampling grid."""
    left_val, left_mat, left_det, left_voxel_vol = _validate_grid_or_raise(left_grid)
    right_val, right_mat, _right_det, _right_voxel_vol = _validate_grid_or_raise(right_grid)

    left_frame_id = str(left_val["spatial"]["frameId"])
    right_frame_id = str(right_val["spatial"]["frameId"])
    frame_match = left_frame_id == right_frame_id

    left_dims = [int(v) for v in left_val["dimensionsXYZ"]]
    right_dims = [int(v) for v in right_val["dimensionsXYZ"]]
    dims_match = left_dims == right_dims

    left_order = str(left_val["storageOrder"])
    right_order = str(right_val["storageOrder"])
    order_match = left_order == right_order

    left_origin = left_mat[:3, 3]
    right_origin = right_mat[:3, 3]
    origin_delta_mm = float(np.linalg.norm(left_origin - right_origin))

    left_spacing = [float(np.linalg.norm(left_mat[:3, i])) for i in range(3)]
    right_spacing = [float(np.linalg.norm(right_mat[:3, i])) for i in range(3)]
    max_spacing_delta_mm = max(abs(a - b) for a, b in zip(left_spacing, right_spacing))
    max_affine_delta = float(np.max(np.abs(left_mat - right_mat)))

    # Evaluate all 8 voxel-center grid corners
    max_corner_delta_mm = 0.0
    for cx_bit in (0, 1):
        for cy_bit in (0, 1):
            for cz_bit in (0, 1):
                l_ijk = np.array(
                    [
                        cx_bit * (left_dims[0] - 1),
                        cy_bit * (left_dims[1] - 1),
                        cz_bit * (left_dims[2] - 1),
                        1.0,
                    ],
                    dtype=np.float64,
                )
                r_ijk = np.array(
                    [
                        cx_bit * (right_dims[0] - 1),
                        cy_bit * (right_dims[1] - 1),
                        cz_bit * (right_dims[2] - 1),
                        1.0,
                    ],
                    dtype=np.float64,
                )
                delta = float(np.linalg.norm((left_mat @ l_ijk)[:3] - (right_mat @ r_ijk)[:3]))
                if delta > max_corner_delta_mm:
                    max_corner_delta_mm = delta

    grid_diff: dict[str, Any] = {
        "frameIdMatch": frame_match,
        "leftFrameId": left_frame_id,
        "rightFrameId": right_frame_id,
        "dimensionsMatch": dims_match,
        "leftDimensionsXYZ": left_dims,
        "rightDimensionsXYZ": right_dims,
        "storageOrderMatch": order_match,
        "leftStorageOrder": left_order,
        "rightStorageOrder": right_order,
        "leftOriginLPS": [_round_coord(v) for v in left_origin],
        "rightOriginLPS": [_round_coord(v) for v in right_origin],
        "originDeltaMm": _round_coord(origin_delta_mm),
        "leftSpacingMm": [_round_coord(v) for v in left_spacing],
        "rightSpacingMm": [_round_coord(v) for v in right_spacing],
        "maxSpacingDeltaMm": _round_coord(max_spacing_delta_mm),
        "maxAffineElementDelta": _round_coord(max_affine_delta),
        "maxCornerDeltaMm": _round_coord(max_corner_delta_mm),
        "originToleranceMm": origin_tol_mm,
        "cornerToleranceMm": corner_tol_mm,
    }

    if not frame_match:
        raise SpatialBooleanError(
            "SPATIAL_MISMATCH",
            f"Operands do not share the same spatial frameId ('{left_frame_id}' vs '{right_frame_id}').",
            details={"reason": "FRAME_ID_MISMATCH", "gridDiff": grid_diff},
            suggestions=[
                "Select operands belonging to the same patient spatial frameId before running boolean set operations."
            ],
        )
    if not dims_match:
        raise SpatialBooleanError(
            "SPATIAL_MISMATCH",
            f"Operands do not share identical regular grid dimensions ({left_dims} vs {right_dims}).",
            details={"reason": "GRID_DIMENSIONS_MISMATCH", "gridDiff": grid_diff},
            suggestions=[
                "Resample one operand onto the target regular sampling grid before running boolean set operations."
            ],
        )
    if not order_match:
        raise SpatialBooleanError(
            "SPATIAL_MISMATCH",
            f"Operands have mismatched storageOrder ('{left_order}' vs '{right_order}').",
            details={"reason": "GRID_STORAGE_ORDER_MISMATCH", "gridDiff": grid_diff},
        )
    if (
        origin_delta_mm > origin_tol_mm
        or max_affine_delta > origin_tol_mm
        or max_corner_delta_mm > corner_tol_mm
    ):
        raise SpatialBooleanError(
            "SPATIAL_MISMATCH",
            (
                f"Operands do not share the same regular sampling grid "
                f"(originDeltaMm={origin_delta_mm:.6f}, maxAffineElementDelta={max_affine_delta:.6f}, "
                f"maxCornerDeltaMm={max_corner_delta_mm:.6f})."
            ),
            details={"reason": "GRID_AFFINE_MISMATCH", "gridDiff": grid_diff},
            suggestions=[
                "Explicitly resample the operands onto a single common RegularGrid before running boolean set operations."
            ],
        )

    canonical_grid = {
        **left_grid,
        "dimensionsXYZ": left_dims,
        "voxelToWorld": [_norm_zero(float(v)) for v in left_val["voxelToWorld"]],
    }
    return canonical_grid, left_mat, left_det, left_voxel_vol


class _CachedCheckpointSliceReader:
    """Read-only mmap-backed D05 checkpoint reader caching one decoded chunk at a time."""

    def __init__(
        self,
        manifest: dict[str, Any],
        payload_path: pathlib.Path | None,
    ) -> None:
        self._file: Any = None
        self._mm: mmap.mmap | None = None
        self._cached_chunk_idx: int = -1
        self._cached_chunk_unpacked: np.ndarray | None = None

        if manifest.get("empty") is True:
            self.reader = MaskCheckpointReader(manifest, b"")
        else:
            if payload_path is None or not payload_path.is_file():
                raise SpatialBooleanError(
                    "CORRUPT_ASSET",
                    "Non-empty mask checkpoint payload file is missing.",
                    details={"reason": "MISSING_CHECKPOINT_PAYLOAD"},
                )
            file_size = payload_path.stat().st_size
            if file_size == 0:
                self.reader = MaskCheckpointReader(manifest, b"")
            else:
                self._file = open(payload_path, "rb")
                self._mm = mmap.mmap(self._file.fileno(), 0, access=mmap.ACCESS_READ)
                self.reader = MaskCheckpointReader(manifest, memoryview(self._mm))

    def close(self) -> None:
        self._cached_chunk_unpacked = None
        self._cached_chunk_idx = -1
        if self._mm is not None:
            try:
                self._mm.close()
            except Exception:
                pass
            self._mm = None
        if self._file is not None:
            try:
                self._file.close()
            except Exception:
                pass
            self._file = None

    def __enter__(self) -> _CachedCheckpointSliceReader:
        return self

    def __exit__(self, *_args: Any) -> None:
        self.close()

    def _get_chunk_unpacked(self, entry: dict[str, Any]) -> np.ndarray:
        idx = int(entry["chunkIndex"])
        if idx == self._cached_chunk_idx and self._cached_chunk_unpacked is not None:
            return self._cached_chunk_unpacked
        raw_bytes = self.reader._decode_chunk_verified(entry)
        lz_s = int(entry["localZStart"])
        lz_e = int(entry["localZEnd"])
        chunk_depth = lz_e - lz_s
        packed_chunk = np.frombuffer(raw_bytes, dtype=np.uint8).reshape(
            (chunk_depth, self.reader.ly, self.reader.row_stride_bytes)
        )
        unpacked = np.unpackbits(
            packed_chunk,
            axis=2,
            count=self.reader.lx,
            bitorder="little",
        )
        self._cached_chunk_idx = idx
        self._cached_chunk_unpacked = unpacked
        return unpacked

    def read_crop_global_z(self, global_z: int) -> tuple[np.ndarray, tuple[int, int, int, int]] | None:
        """Return (crop_2d [ly, lx] uint8, (x0, x1, y0, y1)) if global_z is inside bbox, else None."""
        if self.reader.empty or self.reader.bbox is None:
            return None
        x0, x1, y0, y1, z0, z1 = self.reader.bbox
        if global_z < z0 or global_z >= z1:
            return None
        entry, offset_in_chunk = self.reader._local_z_lookup[global_z - z0]
        unpacked_chunk = self._get_chunk_unpacked(entry)
        return unpacked_chunk[offset_in_chunk], (x0, x1, y0, y1)

    def decode_crop_3d(self) -> tuple[np.ndarray, tuple[int, int, int, int, int, int]] | None:
        """Decode all verified chunks into tight [lz, ly, lx] uint8 crop without full-grid alloc."""
        if self.reader.empty or self.reader.bbox is None:
            return None
        x0, x1, y0, y1, z0, z1 = self.reader.bbox
        crop = np.empty((self.reader.lz, self.reader.ly, self.reader.lx), dtype=np.uint8)
        for entry in self.reader.chunks:
            unpacked = self._get_chunk_unpacked(entry)
            lz_s = int(entry["localZStart"])
            lz_e = int(entry["localZEnd"])
            crop[lz_s:lz_e] = unpacked
        return crop, (x0, x1, y0, y1, z0, z1)


def _resolve_segment_checkpoint_path(
    seg_input: dict[str, Any],
    *,
    allowed_input_roots: list[tuple[str, str | pathlib.Path]],
    label_for_err: str,
) -> tuple[dict[str, Any], pathlib.Path | None]:
    seg_type = seg_input.get("segmentationType", "BINARY")
    if seg_type != "BINARY":
        raise SpatialBooleanError(
            "UNSUPPORTED_FORMAT",
            f"{label_for_err} has unsupported segmentationType '{seg_type}'; only BINARY masks are supported.",
            details={"reason": "UNSUPPORTED_SEGMENTATION_TYPE", "segmentationType": str(seg_type)},
        )

    manifest = seg_input.get("checkpointManifest")
    if not isinstance(manifest, dict):
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            f"{label_for_err} is missing checkpointManifest.",
        )

    raw_path = seg_input.get("checkpointPayloadPath")
    if manifest.get("empty") is True:
        return manifest, None

    if not isinstance(raw_path, str) or not raw_path.strip():
        raise SpatialBooleanError(
            "CORRUPT_ASSET",
            f"Non-empty {label_for_err} is missing checkpointPayloadPath.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD"},
        )

    try:
        resolved = _resolve_authorized_path(
            raw_path,
            allowed_root=None,
            label=f"{label_for_err}.checkpointPayloadPath",
            extra_roots=allowed_input_roots,
        )
    except DicomDecodeError as exc:
        raise SpatialBooleanError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    return manifest, resolved


def _encode_tight_crop_checkpoint(
    crop_zyx: np.ndarray | None,
    bbox: tuple[int, int, int, int, int, int] | None,
    *,
    reference_grid: dict[str, Any],
    segment_id: str,
    segment_number: int,
    segment_label: str,
    voxel_volume_mm3: float,
    slice_digests: list[str],
    logical_mask_sha256: str,
    output_dir: pathlib.Path,
    file_prefix: str,
) -> dict[str, Any]:
    """Encode a tight cropped [lz, ly, lx] uint8 {0, 1} mask into a staged D05 Zstd checkpoint."""
    nx, ny, nz = [int(v) for v in reference_grid["dimensionsXYZ"]]
    safe_label = sanitize_public_text(segment_label, f"Segment_{segment_number}")

    if crop_zyx is None or bbox is None or crop_zyx.size == 0:
        empty_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        empty_token = _empty_slice_token(nx, ny)
        empty_slices = [empty_token] * nz
        manifest: dict[str, Any] = {
            "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
            "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
            "codec": DEFAULT_MASK_CODEC,
            "compressionLevel": DEFAULT_MASK_COMPRESSION_LEVEL,
            "chunkDepthZ": DEFAULT_MASK_CHUNK_DEPTH_Z,
            "segmentNumber": int(segment_number),
            "segmentLabel": safe_label,
            "referenceGrid": reference_grid,
            "empty": True,
            "bboxXYZ": None,
            "localDimsXYZ": [0, 0, 0],
            "rowStrideBytes": 0,
            "voxelCount": 0,
            "logicalMaskSha256": empty_sha,
            "payloadByteLength": 0,
            "indexByteLength": 0,
            "chunks": [],
        }
        obj_digest = compute_object_digest_sha256(
            regular_grid=reference_grid,
            segment_id=segment_id,
            segment_number=segment_number,
            label=safe_label,
            category=None,
            prop_type=None,
            slice_digests=empty_slices,
        )
        return {
            "segmentId": segment_id,
            "segmentNumber": int(segment_number),
            "label": safe_label,
            "voxelCount": 0,
            "volumeMm3": 0.0,
            "volumeMl": 0.0,
            "bboxIjk": None,
            "nonEmptySlices": [],
            "nonEmptySliceCount": 0,
            "sliceDigestsSha256": empty_slices,
            "logicalMaskSha256": empty_sha,
            "objectDigestSha256": obj_digest,
            "checkpointManifest": manifest,
            "stagedCheckpointFileName": None,
            "stagedCheckpointSha256": None,
            "stagedCheckpointByteLength": 0,
        }

    x0, x1, y0, y1, z0, z1 = bbox
    lx = x1 - x0
    ly = y1 - y0
    lz = z1 - z0
    crop_u8 = np.ascontiguousarray((crop_zyx > 0).astype(np.uint8, copy=False))
    voxel_count = int(np.count_nonzero(crop_u8))
    non_empty_local_z = np.flatnonzero(crop_u8.any(axis=(1, 2)))
    non_empty_slices = [int(z0 + lz_i) for lz_i in non_empty_local_z]

    packed = np.ascontiguousarray(np.packbits(crop_u8, axis=2, bitorder="little"))
    row_stride_bytes = int(packed.shape[2])
    step = min(DEFAULT_MASK_CHUNK_DEPTH_Z, lz)
    compressor = zstd.ZstdCompressor(level=DEFAULT_MASK_COMPRESSION_LEVEL)

    chunks: list[dict[str, Any]] = []
    payload_parts: list[bytes] = []
    byte_offset = 0
    for chunk_index, local_z_start in enumerate(range(0, lz, step)):
        local_z_end = min(local_z_start + step, lz)
        raw_chunk = packed[local_z_start:local_z_end].tobytes(order="C")
        comp_chunk = compressor.compress(raw_chunk)
        comp_len = len(comp_chunk)
        chunks.append(
            {
                "chunkIndex": chunk_index,
                "localZStart": local_z_start,
                "localZEnd": local_z_end,
                "globalZStart": z0 + local_z_start,
                "globalZEnd": z0 + local_z_end,
                "byteOffset": byte_offset,
                "compressedByteLength": comp_len,
                "uncompressedByteLength": len(raw_chunk),
                "compressedSha256": _sha256_hex(comp_chunk),
                "uncompressedSha256": _sha256_hex(raw_chunk),
            }
        )
        payload_parts.append(comp_chunk)
        byte_offset += comp_len

    payload_bytes = b"".join(payload_parts)
    index_bytes = json.dumps(chunks, separators=(",", ":"), sort_keys=True).encode("utf-8")

    manifest = {
        "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
        "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
        "codec": DEFAULT_MASK_CODEC,
        "compressionLevel": DEFAULT_MASK_COMPRESSION_LEVEL,
        "chunkDepthZ": DEFAULT_MASK_CHUNK_DEPTH_Z,
        "segmentNumber": int(segment_number),
        "segmentLabel": safe_label,
        "referenceGrid": reference_grid,
        "empty": False,
        "bboxXYZ": [x0, x1, y0, y1, z0, z1],
        "localDimsXYZ": [lx, ly, lz],
        "rowStrideBytes": row_stride_bytes,
        "voxelCount": voxel_count,
        "logicalMaskSha256": logical_mask_sha256,
        "payloadByteLength": len(payload_bytes),
        "indexByteLength": len(index_bytes),
        "chunks": chunks,
    }

    ckpt_sha256 = _sha256_hex(payload_bytes)
    staged_file_name = f"{file_prefix}-{ckpt_sha256[:12]}.bin"
    output_dir.mkdir(parents=True, exist_ok=True)
    _atomic_write_bytes(output_dir / staged_file_name, payload_bytes)

    volume_mm3 = _round_volume(voxel_count * voxel_volume_mm3)
    volume_ml = _round_volume((voxel_count * voxel_volume_mm3) / 1000.0)
    obj_digest = compute_object_digest_sha256(
        regular_grid=reference_grid,
        segment_id=segment_id,
        segment_number=segment_number,
        label=safe_label,
        category=None,
        prop_type=None,
        slice_digests=slice_digests,
    )

    return {
        "segmentId": segment_id,
        "segmentNumber": int(segment_number),
        "label": safe_label,
        "voxelCount": voxel_count,
        "volumeMm3": volume_mm3,
        "volumeMl": volume_ml,
        "bboxIjk": [x0, x1, y0, y1, z0, z1],
        "nonEmptySlices": non_empty_slices,
        "nonEmptySliceCount": len(non_empty_slices),
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_mask_sha256,
        "objectDigestSha256": obj_digest,
        "checkpointManifest": manifest,
        "stagedCheckpointFileName": staged_file_name,
        "stagedCheckpointSha256": ckpt_sha256,
        "stagedCheckpointByteLength": len(payload_bytes),
    }


def _compute_overlaps_with_existing_draft_segments(
    *,
    result_crop: np.ndarray | None,
    result_bbox: tuple[int, int, int, int, int, int] | None,
    result_segment_id: str,
    result_segment_number: int,
    result_segment_label: str,
    result_voxel_count: int,
    existing_draft_segments: list[dict[str, Any]],
    voxel_volume_mm3: float,
    allowed_input_roots: list[tuple[str, str | pathlib.Path]],
) -> list[dict[str, Any]]:
    """Compute exact pairwise overlap entries between a newly written draft segment and existing segments."""
    overlaps: list[dict[str, Any]] = []
    if not existing_draft_segments:
        return overlaps

    for existing in existing_draft_segments:
        ex_id = str(existing["segmentId"])
        if ex_id == result_segment_id:
            continue
        ex_num = int(existing["segmentNumber"])
        ex_label = str(existing["label"])
        ex_count = int(existing["voxelCount"])
        ex_bbox = existing.get("bboxIjk")

        ov_count = 0
        if (
            result_crop is not None
            and result_bbox is not None
            and result_voxel_count > 0
            and ex_count > 0
            and isinstance(ex_bbox, list)
            and len(ex_bbox) == 6
        ):
            rx0, rx1, ry0, ry1, rz0, rz1 = result_bbox
            ex0, ex1, ey0, ey1, ez0, ez1 = [int(v) for v in ex_bbox]
            ix0, ix1 = max(rx0, ex0), min(rx1, ex1)
            iy0, iy1 = max(ry0, ey0), min(ry1, ey1)
            iz0, iz1 = max(rz0, ez0), min(rz1, ez1)
            if ix0 < ix1 and iy0 < iy1 and iz0 < iz1:
                ex_manifest, ex_path = _resolve_segment_checkpoint_path(
                    existing,
                    allowed_input_roots=allowed_input_roots,
                    label_for_err=f"existingDraftSegment({ex_id})",
                )
                with _CachedCheckpointSliceReader(ex_manifest, ex_path) as ex_reader:
                    for gz in range(iz0, iz1):
                        res_slice = result_crop[gz - rz0, iy0 - ry0 : iy1 - ry0, ix0 - rx0 : ix1 - rx0]
                        if not np.any(res_slice):
                            continue
                        ex_plane_info = ex_reader.read_crop_global_z(gz)
                        if ex_plane_info is None:
                            continue
                        ex_plane, (px0, _px1, py0, _py1) = ex_plane_info
                        ex_sub = ex_plane[iy0 - py0 : iy1 - py0, ix0 - px0 : ix1 - px0]
                        ov_count += int(np.count_nonzero((res_slice > 0) & (ex_sub > 0)))

        # Deterministic ordering matching existing seg_import (lower segmentNumber first)
        if ex_num <= result_segment_number:
            seg_ids = [ex_id, result_segment_id]
            seg_nums = [ex_num, result_segment_number]
            seg_labels = [ex_label, result_segment_label]
            rel = _classify_overlap_relation(ov_count, ex_count, result_voxel_count)
        else:
            seg_ids = [result_segment_id, ex_id]
            seg_nums = [result_segment_number, ex_num]
            seg_labels = [result_segment_label, ex_label]
            rel = _classify_overlap_relation(ov_count, result_voxel_count, ex_count)

        overlaps.append(
            {
                "segmentIds": seg_ids,
                "segmentNumbers": seg_nums,
                "segmentLabels": seg_labels,
                "overlapVoxelCount": ov_count,
                "overlapVolumeMm3": _round_volume(ov_count * voxel_volume_mm3),
                "overlapVolumeMl": _round_volume((ov_count * voxel_volume_mm3) / 1000.0),
                "relation": rel,
            }
        )

    return overlaps


def _resolve_io_roots(payload: dict[str, Any]) -> tuple[
    pathlib.Path,
    list[tuple[str, str | pathlib.Path]],
]:
    allowed_input_roots: list[tuple[str, str | pathlib.Path]] = []
    allowed_output_roots: list[tuple[str, str | pathlib.Path]] = []

    raw_allowed = payload.get("allowedRoot")
    raw_in = payload.get("allowedInputRoot")
    raw_out = payload.get("allowedOutputRoot")

    if isinstance(raw_allowed, str) and raw_allowed.strip():
        allowed_input_roots.append(("allowedRoot", raw_allowed.strip()))
        allowed_output_roots.append(("allowedRoot", raw_allowed.strip()))
    if isinstance(raw_in, str) and raw_in.strip():
        allowed_input_roots.append(("allowedInputRoot", raw_in.strip()))
    if isinstance(raw_out, str) and raw_out.strip():
        allowed_output_roots.append(("allowedOutputRoot", raw_out.strip()))

    try:
        output_dir = _resolve_authorized_path(
            payload.get("outputDir"),
            allowed_root=None,
            label="outputDir",
            extra_roots=allowed_output_roots,
        )
    except DicomDecodeError as exc:
        raise SpatialBooleanError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    return output_dir, allowed_input_roots


def _verify_reader_logical_digest(
    reader: _CachedCheckpointSliceReader,
    expected_logical_sha: str,
    nx: int,
    ny: int,
    nz: int,
    label_for_err: str,
) -> int:
    """Verify source checkpoint chunks & canonical logical digest; return exact voxelCount."""
    if reader.reader.manifest.get("logicalMaskSha256") != expected_logical_sha:
        raise SpatialBooleanError(
            "CORRUPT_ASSET",
            f"{label_for_err} manifest logicalMaskSha256 disagrees with expected sourceLogicalMaskSha256.",
            details={"reason": "LOGICAL_DIGEST_MISMATCH"},
        )
    if reader.reader.empty:
        empty_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        if empty_sha != expected_logical_sha:
            raise SpatialBooleanError(
                "CORRUPT_ASSET",
                f"Empty {label_for_err} logicalMaskSha256 does not match canonical empty digest.",
                details={"reason": "LOGICAL_DIGEST_MISMATCH"},
            )
        return 0
    return int(reader.reader.manifest["voxelCount"])


# --- Main Worker Operation 1: segmentation.boolean ---


def run_segmentation_boolean_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute bit-exact union / intersect / subtract on two aligned D05 binary masks."""
    if not isinstance(payload, dict):
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "segmentation.boolean payload must be a JSON object.",
        )

    operation = payload.get("operation")
    if not isinstance(operation, str) or operation not in SUPPORTED_BOOLEAN_OPS:
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            f"Unsupported boolean operation '{operation}'; expected one of union, intersect, subtract.",
            details={"field": "operation"},
        )

    def _progress(pct: int, phase: str, msg: str) -> None:
        if emit_progress is not None:
            emit_progress(pct, phase, msg)

    def _log(msg: str) -> None:
        if emit_stderr is not None:
            emit_stderr(msg)

    output_dir, allowed_input_roots = _resolve_io_roots(payload)

    # 1. Strict grid & spatial frame equality check BEFORE reading mask bytes
    canonical_grid, _affine_mat, affine_det, voxel_volume_mm3 = compare_regular_grids(
        payload.get("leftGrid"),
        payload.get("rightGrid"),
    )
    nx, ny, nz = [int(v) for v in canonical_grid["dimensionsXYZ"]]

    left_seg = payload.get("leftSegment")
    right_seg = payload.get("rightSegment")
    if not isinstance(left_seg, dict) or not isinstance(right_seg, dict):
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "leftSegment and rightSegment must be JSON objects.",
        )

    output_segment_id = str(payload.get("outputSegmentId") or "").strip()
    output_segment_label = str(payload.get("outputSegmentLabel") or "").strip()
    output_segment_number = payload.get("outputSegmentNumber")
    if not output_segment_id or not output_segment_label:
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "outputSegmentId and outputSegmentLabel must be non-empty strings.",
        )
    if not _is_strict_int(output_segment_number) or output_segment_number < 1:
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "outputSegmentNumber must be a positive integer.",
        )

    left_manifest, left_path = _resolve_segment_checkpoint_path(
        left_seg,
        allowed_input_roots=allowed_input_roots,
        label_for_err="leftSegment",
    )
    right_manifest, right_path = _resolve_segment_checkpoint_path(
        right_seg,
        allowed_input_roots=allowed_input_roots,
        label_for_err="rightSegment",
    )

    _log(
        f"[spatial-worker] segmentation.boolean op={operation} dims={nx}x{ny}x{nz} "
        f"left={left_seg.get('segmentId')} right={right_seg.get('segmentId')}"
    )
    _progress(5, "initializing", f"Validated aligned grids for segmentation.{operation}.")

    empty_token = _empty_slice_token(nx, ny)
    slice_digests = [empty_token] * nz

    try:
        with (
            _CachedCheckpointSliceReader(left_manifest, left_path) as left_reader,
            _CachedCheckpointSliceReader(right_manifest, right_path) as right_reader,
        ):
            left_expected_sha = str(left_seg.get("sourceLogicalMaskSha256") or "")
            right_expected_sha = str(right_seg.get("sourceLogicalMaskSha256") or "")
            left_voxel_count = _verify_reader_logical_digest(
                left_reader, left_expected_sha, nx, ny, nz, "leftSegment"
            )
            right_voxel_count = _verify_reader_logical_digest(
                right_reader, right_expected_sha, nx, ny, nz, "rightSegment"
            )

            # Determine active Z range & candidate XY bounding box
            lb = left_reader.reader.bbox
            rb = right_reader.reader.bbox

            active_z_start = 0
            active_z_end = 0
            cand_x0 = 0
            cand_x1 = 0
            cand_y0 = 0
            cand_y1 = 0

            if operation == "union":
                if lb is not None and rb is not None:
                    cand_x0 = min(lb[0], rb[0])
                    cand_x1 = max(lb[1], rb[1])
                    cand_y0 = min(lb[2], rb[2])
                    cand_y1 = max(lb[3], rb[3])
                    active_z_start = min(lb[4], rb[4])
                    active_z_end = max(lb[5], rb[5])
                elif lb is not None:
                    cand_x0, cand_x1, cand_y0, cand_y1, active_z_start, active_z_end = lb
                elif rb is not None:
                    cand_x0, cand_x1, cand_y0, cand_y1, active_z_start, active_z_end = rb
            elif operation == "intersect":
                if lb is not None and rb is not None:
                    ix0, ix1 = max(lb[0], rb[0]), min(lb[1], rb[1])
                    iy0, iy1 = max(lb[2], rb[2]), min(lb[3], rb[3])
                    iz0, iz1 = max(lb[4], rb[4]), min(lb[5], rb[5])
                    if ix0 < ix1 and iy0 < iy1 and iz0 < iz1:
                        cand_x0, cand_x1, cand_y0, cand_y1 = ix0, ix1, iy0, iy1
                        active_z_start, active_z_end = iz0, iz1
            else:  # subtract: A \ B is strictly contained in A's bbox
                if lb is not None:
                    cand_x0, cand_x1, cand_y0, cand_y1, active_z_start, active_z_end = lb

            result_crop: np.ndarray | None = None
            result_bbox: tuple[int, int, int, int, int, int] | None = None

            if active_z_start < active_z_end and cand_x0 < cand_x1 and cand_y0 < cand_y1:
                cand_lx = cand_x1 - cand_x0
                cand_ly = cand_y1 - cand_y0
                cand_lz = active_z_end - active_z_start
                estimated_bytes = max(
                    4096,
                    cand_lx * cand_ly * cand_lz + 3 * cand_lx * cand_ly + nx * ny,
                )
                _check_memory_budget_or_raise(
                    estimated_bytes,
                    payload.get("limits"),
                    context_label=f"segmentation.{operation} ({cand_lx}x{cand_ly}x{cand_lz})",
                    extra_details={
                        "operation": operation,
                        "candidateDimsXYZ": [cand_lx, cand_ly, cand_lz],
                    },
                )
                cand_buf = np.zeros((cand_lz, cand_ly, cand_lx), dtype=np.uint8)
                scratch_full_plane = np.zeros((ny, nx), dtype=np.uint8)
                left_plane_buf = np.zeros((cand_ly, cand_lx), dtype=np.uint8)
                right_plane_buf = np.zeros((cand_ly, cand_lx), dtype=np.uint8)

                total_z = cand_lz
                for step_i, gz in enumerate(range(active_z_start, active_z_end)):
                    if is_cancelled is not None and (step_i & 7) == 0 and is_cancelled():
                        cleanup_staging_temp_files(output_dir)
                        raise SpatialBooleanError(
                            "CANCELLED",
                            f"segmentation.{operation} cancelled at slice {gz}.",
                        )

                    left_info = left_reader.read_crop_global_z(gz)
                    right_info = right_reader.read_crop_global_z(gz)

                    left_plane_buf.fill(0)
                    if left_info is not None:
                        l_crop, (lx0, lx1, ly0, ly1) = left_info
                        ox0, ox1 = max(lx0, cand_x0), min(lx1, cand_x1)
                        oy0, oy1 = max(ly0, cand_y0), min(ly1, cand_y1)
                        if ox0 < ox1 and oy0 < oy1:
                            left_plane_buf[oy0 - cand_y0 : oy1 - cand_y0, ox0 - cand_x0 : ox1 - cand_x0] = (
                                l_crop[oy0 - ly0 : oy1 - ly0, ox0 - lx0 : ox1 - lx0]
                            )

                    right_plane_buf.fill(0)
                    if right_info is not None:
                        r_crop, (rx0, rx1, ry0, ry1) = right_info
                        ox0, ox1 = max(rx0, cand_x0), min(rx1, cand_x1)
                        oy0, oy1 = max(ry0, cand_y0), min(ry1, cand_y1)
                        if ox0 < ox1 and oy0 < oy1:
                            right_plane_buf[oy0 - cand_y0 : oy1 - cand_y0, ox0 - cand_x0 : ox1 - cand_x0] = (
                                r_crop[oy0 - ry0 : oy1 - ry0, ox0 - rx0 : ox1 - rx0]
                            )

                    if operation == "union":
                        res_2d = np.bitwise_or(left_plane_buf, right_plane_buf)
                    elif operation == "intersect":
                        res_2d = np.bitwise_and(left_plane_buf, right_plane_buf)
                    else:  # subtract: left & (~right & 1)
                        res_2d = np.bitwise_and(left_plane_buf, np.bitwise_xor(right_plane_buf, np.uint8(1)))

                    if np.any(res_2d):
                        cand_buf[step_i] = res_2d
                        scratch_full_plane[cand_y0:cand_y1, cand_x0:cand_x1] = res_2d
                        slice_digests[gz] = compute_canonical_slice_digest(scratch_full_plane)
                        scratch_full_plane[cand_y0:cand_y1, cand_x0:cand_x1] = 0

                    if total_z > 0 and (step_i == total_z - 1 or (step_i & 15) == 15):
                        pct = 10 + int(70 * (step_i + 1) / total_z)
                        _progress(pct, "computing", f"Computed slice {step_i + 1}/{total_z} for segmentation.{operation}.")

                # Tighten bbox of cand_buf
                z_occ = np.flatnonzero(cand_buf.any(axis=(1, 2)))
                if z_occ.size > 0:
                    tz0 = int(z_occ[0])
                    tz1 = int(z_occ[-1]) + 1
                    z_slab = cand_buf[tz0:tz1]
                    y_occ = np.flatnonzero(z_slab.any(axis=(0, 2)))
                    ty0 = int(y_occ[0])
                    ty1 = int(y_occ[-1]) + 1
                    zy_slab = z_slab[:, ty0:ty1, :]
                    x_occ = np.flatnonzero(zy_slab.any(axis=(0, 1)))
                    tx0 = int(x_occ[0])
                    tx1 = int(x_occ[-1]) + 1

                    result_crop = np.ascontiguousarray(zy_slab[:, :, tx0:tx1])
                    result_bbox = (
                        cand_x0 + tx0,
                        cand_x0 + tx1,
                        cand_y0 + ty0,
                        cand_y0 + ty1,
                        active_z_start + tz0,
                        active_z_start + tz1,
                    )

            logical_sha = _logical_sha_from_slice_digests(nx, ny, nz, slice_digests)
            _progress(85, "encoding", f"Encoding D05 checkpoint for segmentation.{operation}.")

            result_segment = _encode_tight_crop_checkpoint(
                result_crop,
                result_bbox,
                reference_grid=canonical_grid,
                segment_id=output_segment_id,
                segment_number=int(output_segment_number),
                segment_label=output_segment_label,
                voxel_volume_mm3=voxel_volume_mm3,
                slice_digests=slice_digests,
                logical_mask_sha256=logical_sha,
                output_dir=output_dir,
                file_prefix=f"bool-{operation}",
            )

            existing_draft_segments = payload.get("existingDraftSegments") or []
            overlaps = _compute_overlaps_with_existing_draft_segments(
                result_crop=result_crop,
                result_bbox=result_bbox,
                result_segment_id=output_segment_id,
                result_segment_number=int(output_segment_number),
                result_segment_label=output_segment_label,
                result_voxel_count=int(result_segment["voxelCount"]),
                existing_draft_segments=existing_draft_segments,
                voxel_volume_mm3=voxel_volume_mm3,
                allowed_input_roots=allowed_input_roots,
            )

    except MaskCodecError as exc:
        raise SpatialBooleanError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    computed_at = (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    _progress(100, "staged", f"Completed segmentation.{operation} ({result_segment['voxelCount']} voxels).")
    _log(
        f"[spatial-worker] segmentation.boolean done op={operation} "
        f"left={left_voxel_count} right={right_voxel_count} result={result_segment['voxelCount']}"
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "operation": operation,
        "algorithmId": SEGMENTATION_BOOLEAN_ALGORITHM_ID,
        "algorithmVersion": SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
        "affineDeterminant": _norm_zero(affine_det),
        "voxelVolumeMm3": _norm_zero(voxel_volume_mm3),
        "leftVoxelCount": left_voxel_count,
        "rightVoxelCount": right_voxel_count,
        "resultSegment": result_segment,
        "newSegmentOverlaps": overlaps,
        "computedAt": computed_at,
    }


# --- Exact 3D Connected Component Labeling (6-face / 18-edge / 26-corner) ---


def label_connected_components_3d(
    mask_crop_zyx: np.ndarray,
    connectivity: str,
) -> np.ndarray:
    """Label 3D connected components on a [lz, ly, lx] uint8 {0, 1} mask with exact adjacency.

    - '6-face': SimpleITK ConnectedComponentImageFilter(fullyConnected=False) -> Manhattan == 1.
    - '26-corner': SimpleITK ConnectedComponentImageFilter(fullyConnected=True) -> Chebyshev == 1.
    - '18-edge': SimpleITK 6-connectivity followed by exact 6-direction vectorized NumPy
      edge-neighbor Disjoint Set Union -> face + edge (1 <= dx^2+dy^2+dz^2 <= 2), excluding corners.
    """
    if connectivity not in SUPPORTED_CONNECTIVITY_RULES:
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            f"Unsupported connectivity rule '{connectivity}'; expected '6-face', '18-edge', or '26-corner'.",
            details={"field": "connectivity"},
        )

    if mask_crop_zyx.size == 0 or not np.any(mask_crop_zyx):
        return np.zeros(mask_crop_zyx.shape, dtype=np.uint32)

    # Lazy import SimpleITK only inside background connected-component compute
    import SimpleITK as sitk

    binary_u8 = np.ascontiguousarray((mask_crop_zyx > 0).astype(np.uint8, copy=False))
    sitk_img = sitk.GetImageFromArray(binary_u8)

    if connectivity == "6-face":
        cc_img = sitk.ConnectedComponent(sitk_img, False)
        return np.asarray(sitk.GetArrayFromImage(cc_img), dtype=np.uint32)

    if connectivity == "26-corner":
        cc_img = sitk.ConnectedComponent(sitk_img, True)
        return np.asarray(sitk.GetArrayFromImage(cc_img), dtype=np.uint32)

    # Exact 18-edge: start from 6-face components, then union across the 6 undirected edge shifts!
    cc6_img = sitk.ConnectedComponent(sitk_img, False)
    labels6 = np.asarray(sitk.GetArrayFromImage(cc6_img), dtype=np.uint32)
    max_label = int(labels6.max())
    if max_label <= 1:
        return labels6

    parent = list(range(max_label + 1))

    def _find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def _union(a: int, b: int) -> None:
        ra = _find(a)
        rb = _find(b)
        if ra != rb:
            if ra < rb:
                parent[rb] = ra
            else:
                parent[ra] = rb

    lz, ly, lx = labels6.shape
    # The 6 undirected edge-only offsets (dz^2 + dy^2 + dx^2 == 2):
    edge_pairs: list[tuple[np.ndarray, np.ndarray]] = []
    if ly > 1 and lx > 1:
        edge_pairs.append((labels6[:, :-1, :-1], labels6[:, 1:, 1:]))   # (0, +1, +1)
        edge_pairs.append((labels6[:, :-1, 1:], labels6[:, 1:, :-1]))   # (0, +1, -1)
    if lz > 1 and lx > 1:
        edge_pairs.append((labels6[:-1, :, :-1], labels6[1:, :, 1:]))   # (+1, 0, +1)
        edge_pairs.append((labels6[:-1, :, 1:], labels6[1:, :, :-1]))   # (+1, 0, -1)
    if lz > 1 and ly > 1:
        edge_pairs.append((labels6[:-1, :-1, :], labels6[1:, 1:, :]))   # (+1, +1, 0)
        edge_pairs.append((labels6[:-1, 1:, :], labels6[1:, :-1, :]))   # (+1, -1, 0)

    for a_view, b_view in edge_pairs:
        diff_mask = (a_view > 0) & (b_view > 0) & (a_view != b_view)
        if not np.any(diff_mask):
            continue
        a_vals = a_view[diff_mask].astype(np.uint64, copy=False)
        b_vals = b_view[diff_mask].astype(np.uint64, copy=False)
        lo = np.minimum(a_vals, b_vals)
        hi = np.maximum(a_vals, b_vals)
        # Pack pair into single uint64 key for O(k log k) deduplication in C
        keys = np.unique((lo << np.uint64(32)) | hi)
        for key in keys.tolist():
            _union(int(key >> 32), int(key & 0xFFFFFFFF))

    # Build dense remapping LUT [0..max_label] -> [0..num_18_components]
    root_to_dense: dict[int, int] = {}
    lut = np.zeros(max_label + 1, dtype=np.uint32)
    next_id = 1
    for lbl in range(1, max_label + 1):
        root = _find(lbl)
        dense = root_to_dense.get(root)
        if dense is None:
            dense = next_id
            root_to_dense[root] = dense
            next_id += 1
        lut[lbl] = dense

    return lut[labels6]


# --- Main Worker Operation 2: segmentation.components ---


def run_segmentation_components_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Label 3D connected components with explicit adjacency and optional draft extraction."""
    if not isinstance(payload, dict):
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "segmentation.components payload must be a JSON object.",
        )

    def _progress(pct: int, phase: str, msg: str) -> None:
        if emit_progress is not None:
            emit_progress(pct, phase, msg)

    def _log(msg: str) -> None:
        if emit_stderr is not None:
            emit_stderr(msg)

    output_dir, allowed_input_roots = _resolve_io_roots(payload)

    canonical_grid_raw = payload.get("grid")
    validated_grid, affine_mat, affine_det, voxel_volume_mm3 = _validate_grid_or_raise(
        canonical_grid_raw
    )
    nx, ny, nz = [int(v) for v in validated_grid["dimensionsXYZ"]]
    canonical_grid = {
        **canonical_grid_raw,
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in validated_grid["voxelToWorld"]],
    }

    connectivity = payload.get("connectivity", "6-face")
    if not isinstance(connectivity, str) or connectivity not in SUPPORTED_CONNECTIVITY_RULES:
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            f"Unsupported connectivity '{connectivity}'; expected '6-face', '18-edge', or '26-corner'.",
            details={"field": "connectivity"},
        )

    min_voxels = payload.get("minVoxels", 1)
    if not _is_strict_int(min_voxels) or min_voxels < 1:
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "minVoxels must be a positive integer >= 1.",
            details={"field": "minVoxels"},
        )

    extract_rank = payload.get("extractComponentRank")
    if extract_rank is not None and (not _is_strict_int(extract_rank) or extract_rank < 1):
        raise SpatialBooleanError(
            "INVALID_ARGUMENT",
            "extractComponentRank must be a positive integer >= 1 when provided.",
            details={"field": "extractComponentRank"},
        )

    seg_input = payload.get("segment")
    if not isinstance(seg_input, dict):
        raise SpatialBooleanError("INVALID_ARGUMENT", "segment must be a JSON object.")

    manifest, ckpt_path = _resolve_segment_checkpoint_path(
        seg_input,
        allowed_input_roots=allowed_input_roots,
        label_for_err="segment",
    )

    _log(
        f"[spatial-worker] segmentation.components seg={seg_input.get('segmentId')} "
        f"connectivity={connectivity} minVoxels={min_voxels} extractRank={extract_rank}"
    )
    _progress(5, "initializing", f"Loading D05 checkpoint for segmentation.components ({connectivity}).")

    try:
        with _CachedCheckpointSliceReader(manifest, ckpt_path) as reader:
            expected_sha = str(seg_input.get("sourceLogicalMaskSha256") or "")
            total_source_voxels = _verify_reader_logical_digest(
                reader, expected_sha, nx, ny, nz, "segment"
            )
            if not reader.reader.empty and reader.reader.bbox is not None:
                crop_voxels = reader.reader.lx * reader.reader.ly * reader.reader.lz
                per_voxel_mult = 10 if connectivity == "18-edge" else 6
                estimated_bytes = max(
                    4096,
                    crop_voxels * per_voxel_mult + total_source_voxels * 32 + nx * ny,
                )
                _check_memory_budget_or_raise(
                    estimated_bytes,
                    payload.get("limits"),
                    context_label=(
                        f"segmentation.components ({connectivity}, "
                        f"{reader.reader.lx}x{reader.reader.ly}x{reader.reader.lz})"
                    ),
                    extra_details={
                        "connectivity": connectivity,
                        "cropDimsXYZ": [reader.reader.lx, reader.reader.ly, reader.reader.lz],
                        "voxelCount": total_source_voxels,
                    },
                )
            decoded = reader.decode_crop_3d()
    except MaskCodecError as exc:
        raise SpatialBooleanError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    if is_cancelled is not None and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise SpatialBooleanError("CANCELLED", "segmentation.components cancelled before labeling.")

    components: list[dict[str, Any]] = []
    total_component_count = 0
    excluded_component_count = 0
    extracted_segment: dict[str, Any] | None = None
    extracted_overlaps: list[dict[str, Any]] = []
    extracted_component_id: str | None = None
    extracted_component_rank: int | None = None

    if decoded is not None:
        crop_u8, (x0, _x1, y0, _y1, z0, _z1) = decoded
        _progress(25, "labeling", f"Running exact {connectivity} 3D connected component labeling.")
        labels_crop = label_connected_components_3d(crop_u8, connectivity)

        if is_cancelled is not None and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise SpatialBooleanError("CANCELLED", "segmentation.components cancelled after labeling.")

        _progress(55, "measuring", "Computing per-component bounds, physical volumes, anchors, and D05 digests.")
        zs, ys, xs = np.nonzero(labels_crop)
        lbls = labels_crop[zs, ys, xs]

        if lbls.size > 0:
            order = np.argsort(lbls, kind="mergesort")
            lbls_sorted = lbls[order]
            zs_sorted = zs[order]
            ys_sorted = ys[order]
            xs_sorted = xs[order]

            unique_labels, first_indices, counts = np.unique(
                lbls_sorted, return_index=True, return_counts=True
            )
            total_component_count = int(unique_labels.size)

            empty_token = _empty_slice_token(nx, ny)
            scratch_plane = np.zeros((ny, nx), dtype=np.uint8)

            raw_records: list[tuple[dict[str, Any], int, int]] = []
            for idx in range(total_component_count):
                if is_cancelled is not None and (idx & 15) == 0 and is_cancelled():
                    cleanup_staging_temp_files(output_dir)
                    raise SpatialBooleanError(
                        "CANCELLED",
                        "segmentation.components cancelled during component statistics.",
                    )
                cnt = int(counts[idx])
                if cnt < min_voxels:
                    excluded_component_count += 1
                    continue

                start = int(first_indices[idx])
                end = start + cnt
                cz_local = zs_sorted[start:end]
                cy_local = ys_sorted[start:end]
                cx_local = xs_sorted[start:end]

                gx = cx_local + x0
                gy = cy_local + y0
                gz = cz_local + z0

                bx0 = int(gx.min())
                bx1 = int(gx.max()) + 1
                by0 = int(gy.min())
                by1 = int(gy.max()) + 1
                bz0 = int(gz.min())
                bz1 = int(gz.max()) + 1
                bbox_ijk = [bx0, bx1, by0, by1, bz0, bz1]

                touches_boundary = bool(
                    bx0 == 0 or bx1 == nx or by0 == 0 or by1 == ny or bz0 == 0 or bz1 == nz
                )

                cx_mean = float(gx.mean())
                cy_mean = float(gy.mean())
                cz_mean = float(gz.mean())
                centroid_lps_vec = affine_mat @ np.array([cx_mean, cy_mean, cz_mean, 1.0], dtype=np.float64)

                # Guaranteed interior voxel strictly belonging to this component, closest to centroidIjk
                dx = gx.astype(np.float64) - cx_mean
                dy = gy.astype(np.float64) - cy_mean
                dz = gz.astype(np.float64) - cz_mean
                dist2 = dx * dx + dy * dy + dz * dz
                best_idx = int(np.argmin(dist2))
                ax = int(gx[best_idx])
                ay = int(gy[best_idx])
                az = int(gz[best_idx])
                anchor_lps_vec = affine_mat @ np.array([float(ax), float(ay), float(az), 1.0], dtype=np.float64)

                # Compute exact canonical D05 logicalMaskSha256 for this component alone
                comp_slice_digests = [empty_token] * nz
                # gz is already sorted ascending because np.nonzero yields z-major and mergesort is stable!
                z_vals, z_starts, z_counts = np.unique(gz, return_index=True, return_counts=True)
                for zi in range(z_vals.size):
                    z_slice_idx = int(z_vals[zi])
                    zs0 = int(z_starts[zi])
                    zs1 = zs0 + int(z_counts[zi])
                    ys_z = gy[zs0:zs1]
                    xs_z = gx[zs0:zs1]
                    scratch_plane[ys_z, xs_z] = 1
                    comp_slice_digests[z_slice_idx] = compute_canonical_slice_digest(scratch_plane)
                    scratch_plane[ys_z, xs_z] = 0

                comp_mask_sha = _logical_sha_from_slice_digests(nx, ny, nz, comp_slice_digests)
                vol_mm3 = _round_volume(cnt * voxel_volume_mm3)
                vol_ml = _round_volume((cnt * voxel_volume_mm3) / 1000.0)

                record = {
                    "voxelCount": cnt,
                    "volumeMm3": vol_mm3,
                    "volumeMl": vol_ml,
                    "bboxIjk": bbox_ijk,
                    "centroidIjk": [_round_coord(cx_mean), _round_coord(cy_mean), _round_coord(cz_mean)],
                    "centroidLPS": [_round_coord(v) for v in centroid_lps_vec[:3]],
                    "anchorVoxelIjk": [ax, ay, az],
                    "anchorLPS": [_round_coord(v) for v in anchor_lps_vec[:3]],
                    "touchesBoundary": touches_boundary,
                    "componentMaskSha256": comp_mask_sha,
                }
                raw_records.append((record, start, end))

            # Deterministic ordering: voxelCount DESC, then bboxIjk lexicographically
            raw_records.sort(key=lambda item: (-item[0]["voxelCount"], item[0]["bboxIjk"]))

            for rank_idx, (rec, start, end) in enumerate(raw_records, start=1):
                comp_id = f"comp-{rank_idx:03d}" if rank_idx < 1000 else f"comp-{rank_idx}"
                components.append(
                    {
                        "componentId": comp_id,
                        "rank": rank_idx,
                        **rec,
                    }
                )
                if extract_rank is not None and rank_idx == extract_rank:
                    extracted_component_rank = rank_idx
                    extracted_component_id = comp_id
                    bx0, bx1, by0, by1, bz0, bz1 = rec["bboxIjk"]
                    # Build tight crop of ONLY this component
                    comp_crop = np.zeros((bz1 - bz0, by1 - by0, bx1 - bx0), dtype=np.uint8)
                    gx_c = xs_sorted[start:end] + x0
                    gy_c = ys_sorted[start:end] + y0
                    gz_c = zs_sorted[start:end] + z0
                    comp_crop[gz_c - bz0, gy_c - by0, gx_c - bx0] = 1

                    # Recompute slice digests for the extracted component
                    ext_slice_digests = [empty_token] * nz
                    for local_z in range(bz1 - bz0):
                        plane_c = comp_crop[local_z]
                        if np.any(plane_c):
                            scratch_plane[by0:by1, bx0:bx1] = plane_c
                            ext_slice_digests[bz0 + local_z] = compute_canonical_slice_digest(scratch_plane)
                            scratch_plane[by0:by1, bx0:bx1] = 0
                    ext_logical_sha = _logical_sha_from_slice_digests(nx, ny, nz, ext_slice_digests)

                    ext_seg_id = str(payload.get("extractSegmentId") or f"{seg_input['segmentId']}-{comp_id}")
                    ext_seg_num = int(payload.get("extractSegmentNumber") or 1)
                    ext_seg_label = str(
                        payload.get("extractSegmentLabel")
                        or f"{seg_input.get('label', 'Segment')} {comp_id}"
                    )

                    _progress(80, "extracting", f"Encoding D05 checkpoint for component rank {rank_idx} ({comp_id}).")
                    extracted_segment = _encode_tight_crop_checkpoint(
                        comp_crop,
                        (bx0, bx1, by0, by1, bz0, bz1),
                        reference_grid=canonical_grid,
                        segment_id=ext_seg_id,
                        segment_number=ext_seg_num,
                        segment_label=ext_seg_label,
                        voxel_volume_mm3=voxel_volume_mm3,
                        slice_digests=ext_slice_digests,
                        logical_mask_sha256=ext_logical_sha,
                        output_dir=output_dir,
                        file_prefix=f"comp-r{rank_idx}",
                    )
                    existing_draft_segments = payload.get("existingDraftSegments") or []
                    extracted_overlaps = _compute_overlaps_with_existing_draft_segments(
                        result_crop=comp_crop,
                        result_bbox=(bx0, bx1, by0, by1, bz0, bz1),
                        result_segment_id=ext_seg_id,
                        result_segment_number=ext_seg_num,
                        result_segment_label=ext_seg_label,
                        result_voxel_count=int(extracted_segment["voxelCount"]),
                        existing_draft_segments=existing_draft_segments,
                        voxel_volume_mm3=voxel_volume_mm3,
                        allowed_input_roots=allowed_input_roots,
                    )

    if extract_rank is not None and extracted_segment is None:
        raise SpatialBooleanError(
            "RESOURCE_NOT_FOUND",
            f"Requested component rank {extract_rank} does not exist (found {len(components)} component(s) matching minVoxels={min_voxels}).",
            details={
                "reason": "COMPONENT_RANK_NOT_FOUND",
                "requestedRank": extract_rank,
                "availableComponentCount": len(components),
                "totalComponentCount": total_component_count,
                "minVoxels": min_voxels,
            },
            suggestions=[
                "Inspect the returned component ranks or lower minVoxels before specifying createDraftFromComponentRank."
            ],
        )

    computed_at = (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    total_src_vol_mm3 = _round_volume(total_source_voxels * voxel_volume_mm3)
    total_src_vol_ml = _round_volume((total_source_voxels * voxel_volume_mm3) / 1000.0)

    report_doc = {
        "schemaVersion": SCHEMA_VERSION,
        "measurementKind": "segmentation.components",
        "sourceSegmentation": payload.get("sourceSegmentation"),
        "sourceSegmentId": seg_input.get("segmentId"),
        "sourceSegmentNumber": seg_input.get("segmentNumber"),
        "sourceSegmentLabel": seg_input.get("label"),
        "sourceLogicalMaskSha256": seg_input.get("sourceLogicalMaskSha256"),
        "grid": canonical_grid,
        "connectivity": connectivity,
        "connectivityDescription": CONNECTIVITY_RULE_DESCRIPTIONS[connectivity],
        "minVoxels": min_voxels,
        "algorithmId": SEGMENTATION_COMPONENTS_ALGORITHM_ID,
        "algorithmVersion": SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
        "affineDeterminant": _norm_zero(affine_det),
        "voxelVolumeMm3": _norm_zero(voxel_volume_mm3),
        "totalSourceVoxels": total_source_voxels,
        "totalSourceVolumeMm3": total_src_vol_mm3,
        "totalSourceVolumeMl": total_src_vol_ml,
        "totalComponentCount": total_component_count,
        "filteredComponentCount": len(components),
        "excludedComponentCount": excluded_component_count,
        "components": components,
        "computedAt": computed_at,
    }
    report_bytes = (json.dumps(report_doc, indent=2, sort_keys=True) + "\n").encode("utf-8")
    report_sha = _sha256_hex(report_bytes)
    output_dir.mkdir(parents=True, exist_ok=True)
    _atomic_write_bytes(output_dir / STAGED_COMPONENTS_REPORT_FILENAME, report_bytes)

    _progress(
        100,
        "staged",
        f"Labeled {len(components)} connected component(s) ({connectivity}) from {total_source_voxels} voxels.",
    )
    _log(
        f"[spatial-worker] segmentation.components done connectivity={connectivity} "
        f"total={total_component_count} filtered={len(components)} extractedRank={extracted_component_rank}"
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "algorithmId": SEGMENTATION_COMPONENTS_ALGORITHM_ID,
        "algorithmVersion": SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
        "connectivity": connectivity,
        "connectivityDescription": CONNECTIVITY_RULE_DESCRIPTIONS[connectivity],
        "minVoxels": min_voxels,
        "affineDeterminant": _norm_zero(affine_det),
        "voxelVolumeMm3": _norm_zero(voxel_volume_mm3),
        "totalSourceVoxels": total_source_voxels,
        "totalSourceVolumeMm3": total_src_vol_mm3,
        "totalSourceVolumeMl": total_src_vol_ml,
        "totalComponentCount": total_component_count,
        "filteredComponentCount": len(components),
        "excludedComponentCount": excluded_component_count,
        "components": components,
        "extractedComponentRank": extracted_component_rank,
        "extractedComponentId": extracted_component_id,
        "extractedSegment": extracted_segment,
        "extractedSegmentOverlaps": extracted_overlaps,
        "stagedReportFileName": STAGED_COMPONENTS_REPORT_FILENAME,
        "stagedReportSha256": report_sha,
        "stagedReportByteLength": len(report_bytes),
        "computedAt": computed_at,
    }
