"""Deterministic LPS plane split of a binary segmentation mask with strict conservation (MS-51 / SP-02.d).

Implements Medical Spatial plan §8.1–8.3 & Decisions D03, D05, D07, T2:
- `spatial.splitByPlane`: partitions a pinned BINARY segmentation object into two
  complementary binary masks (`positive` and `negative`) using exact 0-based voxel-center
  patient LPS mm coordinates derived from `RegularGrid.voxelToWorld` (never display-only
  mesh clipping or GPU clip planes).
- Published mathematical semantics:
  - For each foreground voxel center `(i, j, k)`:
        p(i, j, k) = voxelToWorld @ [i, j, k, 1]   (patient LPS mm, float64)
        d(i, j, k) = dot(p(i, j, k) - planeOriginLPS, unitNormalLPS)
  - On-plane ownership (`|d| <= planeToleranceMm`, default `1e-6 mm`):
    - `onPlaneSide == "positive"` (default): `d >= -tol -> positive`, `d < -tol -> negative`
    - `onPlaneSide == "negative"`:           `d > +tol  -> positive`, `d <= +tol -> negative`
  - Normal reversal: negating `planeNormalLPS` negates `d` for every voxel center, so all
    strictly off-plane voxels (`|d| > tol`) swap sides exactly; on-plane voxels continue to
    obey `onPlaneSide`. Negating `planeNormalLPS` and flipping `onPlaneSide` swaps both
    outputs bit-for-bit identically even when `onPlaneVoxelCount > 0`.
- Strict conservation guarantees verified before staging:
  - `positive ∩ negative == ∅` (`intersectionVoxelCount == 0`)
  - `positive ∪ negative == source` voxel-for-voxel (`unionLogicalMaskSha256 == sourceLogicalMaskSha256`)
  - `positiveVoxelCount + negativeVoxelCount == sourceVoxelCount`
  - `positiveVolumeMm3 + negativeVolumeMm3 == sourceVolumeMm3` (exact `count * |det(M[:3,:3])|`)
  - Geometric volume ratios are explicitly tagged as research-only (`research-only-geometric-volume`),
    never clinical FLR / resectability advice.
- Zero half-pair outputs on invalid inputs (zero/non-unit normal, frameId mismatch), memory
  budget overflow (`LIMIT_EXCEEDED`), worker failure, or cancellation (`CANCELLED`).
"""

from __future__ import annotations

import datetime
import json
import math
import pathlib
from collections.abc import Callable
from typing import Any

import numpy as np

from .dicom_decode import (
    _atomic_write_bytes,
    _norm_zero,
    sanitize_public_text,
)
from .geometry import SCHEMA_VERSION
from .mask_codec import MaskCodecError
from .seg_import import compute_canonical_slice_digest
from .spatial_boolean import (
    SpatialBooleanError,
    _CachedCheckpointSliceReader,
    _classify_overlap_relation,
    _compute_overlaps_with_existing_draft_segments,
    _empty_slice_token,
    _encode_tight_crop_checkpoint,
    _is_strict_int,
    _logical_sha_from_slice_digests,
    _resolve_io_roots,
    _resolve_segment_checkpoint_path,
    _round_coord,
    _round_volume,
    _sha256_hex,
    _validate_grid_or_raise,
    _verify_reader_logical_digest,
)
from .spatial_compute import (
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)

SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID = "spatial.split-by-plane.voxel-center-lps"
SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION = "1.0.0"

DEFAULT_PLANE_TOLERANCE_MM = 1e-6
MAX_PLANE_TOLERANCE_MM = 0.1
PLANE_NORMAL_ZERO_EPSILON = 1e-9
PLANE_UNIT_NORMAL_TOLERANCE = 1e-3

SPLIT_GEOMETRIC_RATIO_SCOPE = "research-only-geometric-volume"
SPLIT_CLINICAL_DISCLAIMER = (
    "Geometric volume split ratios are for research-only spatial quantification "
    "and do not represent functional liver remnant (FLR), physiological reserve, "
    "or clinical resectability advice."
)

PLANE_SPLIT_SIGNED_DISTANCE_FORMULA = (
    "d(i,j,k) = (voxelToWorld * [i,j,k,1] - planeOriginLPS) . unitNormalLPS"
)
PLANE_SPLIT_NORMAL_REVERSAL_RULE = (
    "Negating planeNormalLPS negates d(i,j,k) for every voxel center: all strictly "
    "off-plane voxels (|d| > planeToleranceMm) swap sides exactly between positive and "
    "negative. On-plane voxels (|d| <= planeToleranceMm) continue to follow onPlaneSide; "
    "negating planeNormalLPS and flipping onPlaneSide swaps both outputs bit-for-bit "
    "identically even when onPlaneVoxelCount > 0."
)

SUPPORTED_ON_PLANE_SIDES = frozenset({"positive", "negative"})
STAGED_SPLIT_REPORT_FILENAME = "spatial-split-plane-result.json"


class SpatialSplitError(Exception):
    """Structured path-redacted error for spatial.splitByPlane."""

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
            f"Spatial split-by-plane operation failed with {code}.",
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


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _validate_vec3(raw: Any, field: str) -> tuple[float, float, float]:
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            f"{field} must be a 3-element finite vector [x, y, z].",
            details={"field": field},
        )
    if not all(_is_finite_number(v) for v in raw):
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            f"{field} must contain 3 finite numbers (no NaN or Infinity).",
            details={"field": field},
        )
    return float(raw[0]), float(raw[1]), float(raw[2])


def _describe_on_plane_rule(on_plane_side: str, tol: float) -> str:
    if on_plane_side == "positive":
        return (
            f"On-plane voxel centers (|d| <= {tol} mm) are assigned to positive: "
            f"d >= -{tol} -> positive, d < -{tol} -> negative."
        )
    return (
        f"On-plane voxel centers (|d| <= {tol} mm) are assigned to negative: "
        f"d > {tol} -> positive, d <= {tol} -> negative."
    )


def _check_split_memory_budget_or_raise(
    estimated_bytes: int,
    raw_limits: Any,
    *,
    context_label: str,
    extra_details: dict[str, Any] | None = None,
) -> None:
    """Enforce heavy-worker memory budget BEFORE allocating 3D split buffers (plan §8.3)."""
    budget_bytes, reserved_bytes, available_heavy, _batch = resolve_worker_memory_budget(raw_limits)
    if estimated_bytes > available_heavy:
        raise SpatialSplitError(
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
            suggestions=[
                "Increase worker memory budget (maxMemoryBytes) or reduce reservedInteractiveBytes.",
                "Crop or narrow the source segmentation bounding box before running spatial.splitByPlane.",
            ],
        )


def _extract_tight_crop(
    buf_zyx: np.ndarray,
    base_x0: int,
    base_y0: int,
    base_z0: int,
) -> tuple[np.ndarray | None, tuple[int, int, int, int, int, int] | None]:
    """Shrink a candidate [lz, ly, lx] uint8 buffer to its exact non-zero bounding box."""
    if not np.any(buf_zyx):
        return None, None
    z_any = np.flatnonzero(buf_zyx.any(axis=(1, 2)))
    y_any = np.flatnonzero(buf_zyx.any(axis=(0, 2)))
    x_any = np.flatnonzero(buf_zyx.any(axis=(0, 1)))
    lz0, lz1 = int(z_any[0]), int(z_any[-1]) + 1
    ly0, ly1 = int(y_any[0]), int(y_any[-1]) + 1
    lx0, lx1 = int(x_any[0]), int(x_any[-1]) + 1
    tight = np.ascontiguousarray(buf_zyx[lz0:lz1, ly0:ly1, lx0:lx1])
    bbox = (
        base_x0 + lx0,
        base_x0 + lx1,
        base_y0 + ly0,
        base_y0 + ly1,
        base_z0 + lz0,
        base_z0 + lz1,
    )
    return tight, bbox


def _cleanup_created_files(
    output_dir: pathlib.Path,
    created_files: list[pathlib.Path],
) -> None:
    for path in created_files:
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass
    cleanup_staging_temp_files(output_dir)


def run_spatial_split_by_plane_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Partition a pinned BINARY segmentation mask into two complementary halves by an LPS plane."""
    if not isinstance(payload, dict):
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            "spatial.splitByPlane payload must be a JSON object.",
        )

    def _progress(pct: int, phase: str, msg: str) -> None:
        if emit_progress is not None:
            emit_progress(pct, phase, msg)

    def _log(msg: str) -> None:
        if emit_stderr is not None:
            emit_stderr(msg)

    # 1. Validate standardized RegularGrid (patient LPS mm, invertible 4x4 affine)
    try:
        output_dir, allowed_input_roots = _resolve_io_roots(payload)
        grid_val, affine_mat, affine_det, voxel_volume_mm3 = _validate_grid_or_raise(
            payload.get("grid")
        )
    except SpatialBooleanError as exc:
        raise SpatialSplitError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in grid_val["dimensionsXYZ"]]
    grid_frame_id = str(grid_val["spatial"]["frameId"])
    canonical_grid = {
        **payload["grid"],
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in grid_val["voxelToWorld"]],
    }

    # 2. Validate reference frame & plane coordinate system / unit
    plane_coord_sys = payload.get("planeCoordinateSystem", "LPS")
    if plane_coord_sys != "LPS":
        raise SpatialSplitError(
            "SPATIAL_MISMATCH",
            f"Plane coordinate system must be 'LPS' (got {plane_coord_sys!r}).",
            details={
                "reason": "PLANE_COORDINATE_SYSTEM_MISMATCH",
                "expectedCoordinateSystem": "LPS",
                "receivedCoordinateSystem": str(plane_coord_sys),
            },
            suggestions=[
                "Convert the plane origin and unit normal into patient LPS millimeters before calling spatial.splitByPlane."
            ],
        )

    plane_unit = payload.get("planeUnit", "mm")
    if plane_unit != "mm":
        raise SpatialSplitError(
            "SPATIAL_MISMATCH",
            f"Plane unit must be 'mm' (got {plane_unit!r}).",
            details={
                "reason": "PLANE_UNIT_MISMATCH",
                "expectedUnit": "mm",
                "receivedUnit": str(plane_unit),
            },
            suggestions=[
                "Provide planeOriginLPS in millimeters ('mm') matching patient LPS space."
            ],
        )

    requested_frame_id = payload.get("frameId")
    if requested_frame_id is not None:
        if not isinstance(requested_frame_id, str) or not requested_frame_id.strip():
            raise SpatialSplitError(
                "INVALID_ARGUMENT",
                "frameId must be a non-empty string when provided.",
                details={"field": "frameId"},
            )
        if requested_frame_id.strip() != grid_frame_id:
            raise SpatialSplitError(
                "SPATIAL_MISMATCH",
                (
                    f"Plane frameId '{requested_frame_id.strip()}' does not match source "
                    f"segmentation spatial frameId '{grid_frame_id}'."
                ),
                details={
                    "reason": "FRAME_ID_MISMATCH",
                    "expectedFrameId": requested_frame_id.strip(),
                    "sourceFrameId": grid_frame_id,
                },
                suggestions=[
                    "Ensure the splitting plane is defined in the exact patient spatial frameId of the source segmentation, or transform the plane explicitly first."
                ],
            )

    # 3. Validate plane origin, unit normal, tolerance, and onPlaneSide
    ox, oy, oz = _validate_vec3(payload.get("planeOriginLPS"), "planeOriginLPS")
    in_nx, in_ny, in_nz = _validate_vec3(payload.get("planeNormalLPS"), "planeNormalLPS")
    norm = math.sqrt(in_nx * in_nx + in_ny * in_ny + in_nz * in_nz)

    if not math.isfinite(norm) or norm <= PLANE_NORMAL_ZERO_EPSILON:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            "planeNormalLPS must be a non-zero unit vector (received zero or near-zero normal).",
            details={
                "reason": "ZERO_PLANE_NORMAL",
                "field": "planeNormalLPS",
                "norm": _norm_zero(norm) if math.isfinite(norm) else None,
                "zeroNormalEpsilon": PLANE_NORMAL_ZERO_EPSILON,
            },
            suggestions=[
                "Provide a finite unit normal vector in patient LPS coordinates (e.g. [1, 0, 0])."
            ],
        )

    if abs(norm - 1.0) > PLANE_UNIT_NORMAL_TOLERANCE:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            (
                f"planeNormalLPS must be a unit vector (||n||={norm:.6f}, "
                f"tolerance={PLANE_UNIT_NORMAL_TOLERANCE})."
            ),
            details={
                "reason": "NON_UNIT_PLANE_NORMAL",
                "field": "planeNormalLPS",
                "norm": _round_coord(norm),
                "unitNormalTolerance": PLANE_UNIT_NORMAL_TOLERANCE,
            },
            suggestions=[
                "Normalize planeNormalLPS to unit length (n / ||n||) before calling spatial.splitByPlane."
            ],
        )

    # Refine accepted near-unit vector to full IEEE-754 float64 unit precision
    nx_u = in_nx / norm
    ny_u = in_ny / norm
    nz_u = in_nz / norm

    raw_tol = payload.get("planeToleranceMm", DEFAULT_PLANE_TOLERANCE_MM)
    if not _is_finite_number(raw_tol) or float(raw_tol) < 0.0 or float(raw_tol) > MAX_PLANE_TOLERANCE_MM:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            f"planeToleranceMm must be a finite number in [0, {MAX_PLANE_TOLERANCE_MM}].",
            details={"field": "planeToleranceMm"},
        )
    tol = float(raw_tol)

    on_plane_side = payload.get("onPlaneSide", "positive")
    if not isinstance(on_plane_side, str) or on_plane_side not in SUPPORTED_ON_PLANE_SIDES:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            f"onPlaneSide must be 'positive' or 'negative' (got {on_plane_side!r}).",
            details={"field": "onPlaneSide"},
        )

    # 4. Validate source & output segment metadata
    source_seg = payload.get("sourceSegment")
    if not isinstance(source_seg, dict):
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            "sourceSegment must be a JSON object.",
            details={"field": "sourceSegment"},
        )

    pos_seg_id = str(payload.get("positiveSegmentId") or "").strip()
    neg_seg_id = str(payload.get("negativeSegmentId") or "").strip()
    pos_seg_label = str(payload.get("positiveSegmentLabel") or "").strip()
    neg_seg_label = str(payload.get("negativeSegmentLabel") or "").strip()
    pos_seg_num = payload.get("positiveSegmentNumber")
    neg_seg_num = payload.get("negativeSegmentNumber")

    if not pos_seg_id or not neg_seg_id or not pos_seg_label or not neg_seg_label:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            "positiveSegmentId, negativeSegmentId, positiveSegmentLabel, and negativeSegmentLabel must be non-empty strings.",
        )
    if pos_seg_id == neg_seg_id:
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            "positiveSegmentId and negativeSegmentId must be distinct.",
            details={"field": "negativeSegmentId"},
        )
    if (
        not _is_strict_int(pos_seg_num)
        or pos_seg_num < 1
        or not _is_strict_int(neg_seg_num)
        or neg_seg_num < 1
        or pos_seg_num == neg_seg_num
    ):
        raise SpatialSplitError(
            "INVALID_ARGUMENT",
            "positiveSegmentNumber and negativeSegmentNumber must be distinct positive integers.",
        )

    try:
        src_manifest, src_path = _resolve_segment_checkpoint_path(
            source_seg,
            allowed_input_roots=allowed_input_roots,
            label_for_err="sourceSegment",
        )
    except SpatialBooleanError as exc:
        raise SpatialSplitError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    _log(
        f"[spatial-worker] spatial.splitByPlane dims={nx}x{ny}x{nz} "
        f"src={source_seg.get('segmentId')} onPlaneSide={on_plane_side} tol={tol}"
    )
    _progress(5, "initializing", "Validated patient LPS plane and source segmentation grid.")

    empty_token = _empty_slice_token(nx, ny)
    pos_slice_digests = [empty_token] * nz
    neg_slice_digests = [empty_token] * nz
    union_slice_digests = [empty_token] * nz

    created_staged_files: list[pathlib.Path] = []

    try:
        with _CachedCheckpointSliceReader(src_manifest, src_path) as src_reader:
            src_expected_sha = str(source_seg.get("sourceLogicalMaskSha256") or "")
            source_voxel_count = _verify_reader_logical_digest(
                src_reader,
                src_expected_sha,
                nx,
                ny,
                nz,
                "sourceSegment",
            )

            if is_cancelled is not None and is_cancelled():
                _cleanup_created_files(output_dir, created_staged_files)
                raise SpatialSplitError(
                    "CANCELLED",
                    "spatial.splitByPlane cancelled before mask allocation.",
                )

            pos_crop: np.ndarray | None = None
            pos_bbox: tuple[int, int, int, int, int, int] | None = None
            neg_crop: np.ndarray | None = None
            neg_bbox: tuple[int, int, int, int, int, int] | None = None

            pos_voxel_count = 0
            neg_voxel_count = 0
            on_plane_voxel_count = 0
            intersection_voxel_count = 0

            src_bbox = src_reader.reader.bbox
            if src_bbox is not None and not src_reader.reader.empty:
                x0, x1, y0, y1, z0, z1 = src_bbox
                lx = x1 - x0
                ly = y1 - y0
                lz = z1 - z0

                # Pre-allocation resource budget guard (plan §8.3): BEFORE allocating 3D buffers!
                estimated_bytes = max(
                    4096,
                    2 * lx * ly * lz + 32 * lx * ly + nx * ny,
                )
                _check_split_memory_budget_or_raise(
                    estimated_bytes,
                    payload.get("limits"),
                    context_label=f"spatial.splitByPlane ({lx}x{ly}x{lz})",
                    extra_details={
                        "sourceDimsXYZ": [lx, ly, lz],
                        "sourceVoxelCount": int(source_voxel_count),
                    },
                )

                pos_buf = np.zeros((lz, ly, lx), dtype=np.uint8)
                neg_buf = np.zeros((lz, ly, lx), dtype=np.uint8)
                scratch_full_plane = np.zeros((ny, nx), dtype=np.uint8)

                # Precompute slice-invariant 1D voxel-center index grids
                xs = np.arange(x0, x1, dtype=np.float64)[np.newaxis, :]
                ys = np.arange(y0, y1, dtype=np.float64)[:, np.newaxis]

                m00, m01, m02, m03 = (
                    float(affine_mat[0, 0]),
                    float(affine_mat[0, 1]),
                    float(affine_mat[0, 2]),
                    float(affine_mat[0, 3]),
                )
                m10, m11, m12, m13 = (
                    float(affine_mat[1, 0]),
                    float(affine_mat[1, 1]),
                    float(affine_mat[1, 2]),
                    float(affine_mat[1, 3]),
                )
                m20, m21, m22, m23 = (
                    float(affine_mat[2, 0]),
                    float(affine_mat[2, 1]),
                    float(affine_mat[2, 2]),
                    float(affine_mat[2, 3]),
                )

                # Base XY terms shared across all Z slices
                px_xy = m00 * xs + m01 * ys
                py_xy = m10 * xs + m11 * ys
                pz_xy = m20 * xs + m21 * ys

                for step_i, gz in enumerate(range(z0, z1)):
                    if is_cancelled is not None and (step_i & 3) == 0 and is_cancelled():
                        _cleanup_created_files(output_dir, created_staged_files)
                        raise SpatialSplitError(
                            "CANCELLED",
                            "spatial.splitByPlane cancelled during slice classification.",
                        )

                    plane_info = src_reader.read_crop_global_z(gz)
                    if plane_info is None:
                        continue
                    src_plane, _ = plane_info
                    src_bool = src_plane > 0
                    if not np.any(src_bool):
                        continue

                    # Exact voxel-center LPS coordinates in float64
                    px = px_xy + (m02 * gz + m03)
                    py = py_xy + (m12 * gz + m13)
                    pz = pz_xy + (m22 * gz + m23)
                    signed_dist = (px - ox) * nx_u + (py - oy) * ny_u + (pz - oz) * nz_u

                    on_plane_voxel_count += int(
                        np.count_nonzero(src_bool & (np.abs(signed_dist) <= tol))
                    )

                    if on_plane_side == "positive":
                        is_pos = signed_dist >= -tol
                    else:
                        is_pos = signed_dist > tol

                    pos_plane = src_bool & is_pos
                    neg_plane = src_bool & (~is_pos)

                    # Strict per-slice conservation checks
                    intersection_voxel_count += int(np.count_nonzero(pos_plane & neg_plane))
                    pos_u8 = pos_plane.astype(np.uint8)
                    neg_u8 = neg_plane.astype(np.uint8)
                    pos_buf[step_i] = pos_u8
                    neg_buf[step_i] = neg_u8

                    slice_pos_count = int(np.count_nonzero(pos_u8))
                    slice_neg_count = int(np.count_nonzero(neg_u8))
                    pos_voxel_count += slice_pos_count
                    neg_voxel_count += slice_neg_count

                    if slice_pos_count > 0:
                        scratch_full_plane[y0:y1, x0:x1] = pos_u8
                        pos_slice_digests[gz] = compute_canonical_slice_digest(scratch_full_plane)
                        scratch_full_plane[y0:y1, x0:x1] = 0

                    if slice_neg_count > 0:
                        scratch_full_plane[y0:y1, x0:x1] = neg_u8
                        neg_slice_digests[gz] = compute_canonical_slice_digest(scratch_full_plane)
                        scratch_full_plane[y0:y1, x0:x1] = 0

                    union_u8 = pos_u8 | neg_u8
                    if np.any(union_u8):
                        scratch_full_plane[y0:y1, x0:x1] = union_u8
                        union_slice_digests[gz] = compute_canonical_slice_digest(scratch_full_plane)
                        scratch_full_plane[y0:y1, x0:x1] = 0

                    if step_i == lz - 1 or (step_i & 7) == 7:
                        pct = 10 + int(60 * (step_i + 1) / max(1, lz))
                        _progress(
                            pct,
                            "computing",
                            f"Classified voxel centers for {step_i + 1}/{lz} slices.",
                        )

                pos_crop, pos_bbox = _extract_tight_crop(pos_buf, x0, y0, z0)
                neg_crop, neg_bbox = _extract_tight_crop(neg_buf, x0, y0, z0)

            if is_cancelled is not None and is_cancelled():
                _cleanup_created_files(output_dir, created_staged_files)
                raise SpatialSplitError(
                    "CANCELLED",
                    "spatial.splitByPlane cancelled before staging outputs.",
                )

            pos_logical_sha = _logical_sha_from_slice_digests(nx, ny, nz, pos_slice_digests)
            neg_logical_sha = _logical_sha_from_slice_digests(nx, ny, nz, neg_slice_digests)
            union_logical_sha = _logical_sha_from_slice_digests(nx, ny, nz, union_slice_digests)

            # Strict conservation invariant assertions (AC2)
            if (
                intersection_voxel_count != 0
                or (pos_voxel_count + neg_voxel_count) != source_voxel_count
                or union_logical_sha != src_expected_sha
            ):
                _cleanup_created_files(output_dir, created_staged_files)
                raise SpatialSplitError(
                    "WORKER_FAILED",
                    (
                        "Plane split failed internal conservation verification "
                        f"(intersection={intersection_voxel_count}, "
                        f"pos+neg={pos_voxel_count + neg_voxel_count}, "
                        f"source={source_voxel_count})."
                    ),
                    details={
                        "reason": "CONSERVATION_CHECK_FAILED",
                        "intersectionVoxelCount": intersection_voxel_count,
                        "positiveVoxelCount": pos_voxel_count,
                        "negativeVoxelCount": neg_voxel_count,
                        "sourceVoxelCount": source_voxel_count,
                    },
                )

            _progress(75, "staging", "Encoding complementary positive & negative D05 checkpoints.")

            pos_staged = _encode_tight_crop_checkpoint(
                pos_crop,
                pos_bbox,
                reference_grid=canonical_grid,
                segment_id=pos_seg_id,
                segment_number=pos_seg_num,
                segment_label=pos_seg_label,
                voxel_volume_mm3=voxel_volume_mm3,
                slice_digests=pos_slice_digests,
                logical_mask_sha256=pos_logical_sha,
                output_dir=output_dir,
                file_prefix="split-pos",
            )
            if pos_staged.get("stagedCheckpointFileName"):
                created_staged_files.append(output_dir / pos_staged["stagedCheckpointFileName"])

            neg_staged = _encode_tight_crop_checkpoint(
                neg_crop,
                neg_bbox,
                reference_grid=canonical_grid,
                segment_id=neg_seg_id,
                segment_number=neg_seg_num,
                segment_label=neg_seg_label,
                voxel_volume_mm3=voxel_volume_mm3,
                slice_digests=neg_slice_digests,
                logical_mask_sha256=neg_logical_sha,
                output_dir=output_dir,
                file_prefix="split-neg",
            )
            if neg_staged.get("stagedCheckpointFileName"):
                created_staged_files.append(output_dir / neg_staged["stagedCheckpointFileName"])

            if is_cancelled is not None and is_cancelled():
                _cleanup_created_files(output_dir, created_staged_files)
                raise SpatialSplitError(
                    "CANCELLED",
                    "spatial.splitByPlane cancelled before finalizing report.",
                )

            # Compute overlaps: guaranteed disjoint pair [positive, negative] + existing draft segments
            if pos_seg_num < neg_seg_num:
                pair_entry = {
                    "segmentIds": [pos_seg_id, neg_seg_id],
                    "segmentNumbers": [pos_seg_num, neg_seg_num],
                    "segmentLabels": [pos_staged["label"], neg_staged["label"]],
                    "overlapVoxelCount": 0,
                    "overlapVolumeMm3": 0.0,
                    "overlapVolumeMl": 0.0,
                    "relation": _classify_overlap_relation(0, pos_voxel_count, neg_voxel_count),
                }
            else:
                pair_entry = {
                    "segmentIds": [neg_seg_id, pos_seg_id],
                    "segmentNumbers": [neg_seg_num, pos_seg_num],
                    "segmentLabels": [neg_staged["label"], pos_staged["label"]],
                    "overlapVoxelCount": 0,
                    "overlapVolumeMm3": 0.0,
                    "overlapVolumeMl": 0.0,
                    "relation": _classify_overlap_relation(0, neg_voxel_count, pos_voxel_count),
                }

            new_overlaps: list[dict[str, Any]] = [pair_entry]
            raw_existing = payload.get("existingDraftSegments")
            if isinstance(raw_existing, list) and raw_existing:
                filtered_existing = [
                    ex
                    for ex in raw_existing
                    if isinstance(ex, dict)
                    and str(ex.get("segmentId") or "") not in (pos_seg_id, neg_seg_id)
                ]
                if filtered_existing:
                    pos_draft_overlaps = _compute_overlaps_with_existing_draft_segments(
                        result_crop=pos_crop,
                        result_bbox=pos_bbox,
                        result_segment_id=pos_seg_id,
                        result_segment_number=pos_seg_num,
                        result_segment_label=pos_staged["label"],
                        result_voxel_count=pos_voxel_count,
                        existing_draft_segments=filtered_existing,
                        voxel_volume_mm3=voxel_volume_mm3,
                        allowed_input_roots=allowed_input_roots,
                    )
                    neg_draft_overlaps = _compute_overlaps_with_existing_draft_segments(
                        result_crop=neg_crop,
                        result_bbox=neg_bbox,
                        result_segment_id=neg_seg_id,
                        result_segment_number=neg_seg_num,
                        result_segment_label=neg_staged["label"],
                        result_voxel_count=neg_voxel_count,
                        existing_draft_segments=filtered_existing,
                        voxel_volume_mm3=voxel_volume_mm3,
                        allowed_input_roots=allowed_input_roots,
                    )
                    new_overlaps.extend(pos_draft_overlaps)
                    new_overlaps.extend(neg_draft_overlaps)

            source_vol_mm3 = _round_volume(source_voxel_count * voxel_volume_mm3)
            source_vol_ml = _round_volume((source_voxel_count * voxel_volume_mm3) / 1000.0)
            pos_vol_mm3 = float(pos_staged["volumeMm3"])
            pos_vol_ml = float(pos_staged["volumeMl"])
            neg_vol_mm3 = float(neg_staged["volumeMm3"])
            neg_vol_ml = float(neg_staged["volumeMl"])
            vol_sum_delta_mm3 = _norm_zero(abs((pos_vol_mm3 + neg_vol_mm3) - source_vol_mm3))

            if source_voxel_count > 0:
                pos_ratio: float | None = float(pos_voxel_count) / float(source_voxel_count)
                neg_ratio: float | None = float(neg_voxel_count) / float(source_voxel_count)
                pos_pct: float | None = pos_ratio * 100.0
                neg_pct: float | None = neg_ratio * 100.0
            else:
                pos_ratio = None
                neg_ratio = None
                pos_pct = None
                neg_pct = None

            plane_def = {
                "frameId": grid_frame_id,
                "coordinateSystem": "LPS",
                "unit": "mm",
                "originLPS": [_norm_zero(ox), _norm_zero(oy), _norm_zero(oz)],
                "inputNormalLPS": [_norm_zero(in_nx), _norm_zero(in_ny), _norm_zero(in_nz)],
                "unitNormalLPS": [_norm_zero(nx_u), _norm_zero(ny_u), _norm_zero(nz_u)],
                "inputNormalNorm": _norm_zero(norm),
                "planeToleranceMm": _norm_zero(tol),
                "onPlaneSide": on_plane_side,
            }

            semantics = {
                "coordinateBasis": "voxel-center-lps-mm",
                "signedDistanceFormula": PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
                "displayClipPlaneUsed": False,
                "onPlaneSide": on_plane_side,
                "onPlaneOwnershipRule": _describe_on_plane_rule(on_plane_side, tol),
                "planeToleranceMm": _norm_zero(tol),
                "unitNormalTolerance": PLANE_UNIT_NORMAL_TOLERANCE,
                "zeroNormalEpsilon": PLANE_NORMAL_ZERO_EPSILON,
                "normalReversalRule": PLANE_SPLIT_NORMAL_REVERSAL_RULE,
            }

            conservation = {
                "sourceVoxelCount": int(source_voxel_count),
                "positiveVoxelCount": int(pos_voxel_count),
                "negativeVoxelCount": int(neg_voxel_count),
                "onPlaneVoxelCount": int(on_plane_voxel_count),
                "intersectionVoxelCount": 0,
                "voxelSumEqualsSource": True,
                "unionEqualsSource": True,
                "unionLogicalMaskSha256": union_logical_sha,
                "sourceVolumeMm3": source_vol_mm3,
                "sourceVolumeMl": source_vol_ml,
                "positiveVolumeMm3": pos_vol_mm3,
                "positiveVolumeMl": pos_vol_ml,
                "negativeVolumeMm3": neg_vol_mm3,
                "negativeVolumeMl": neg_vol_ml,
                "volumeSumDeltaMm3": vol_sum_delta_mm3,
                "positiveGeometricRatio": pos_ratio,
                "negativeGeometricRatio": neg_ratio,
                "positiveGeometricPercent": pos_pct,
                "negativeGeometricPercent": neg_pct,
                "geometricRatioScope": SPLIT_GEOMETRIC_RATIO_SCOPE,
                "clinicalDisclaimer": SPLIT_CLINICAL_DISCLAIMER,
            }

            computed_at = (
                datetime.datetime.now(datetime.timezone.utc)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z")
            )

            report_doc = {
                "schemaVersion": SCHEMA_VERSION,
                "operationId": "spatial.splitByPlane",
                "algorithmId": SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
                "algorithmVersion": SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
                "sourceSegmentation": payload.get("sourceSegmentation"),
                "sourceSegmentId": source_seg.get("segmentId"),
                "sourceSegmentNumber": source_seg.get("segmentNumber"),
                "sourceSegmentLabel": source_seg.get("label"),
                "sourceLogicalMaskSha256": src_expected_sha,
                "grid": canonical_grid,
                "affineDeterminant": _norm_zero(float(affine_det)),
                "voxelVolumeMm3": _round_volume(voxel_volume_mm3),
                "plane": plane_def,
                "semantics": semantics,
                "conservation": conservation,
                "positive": {
                    "segmentId": pos_staged["segmentId"],
                    "segmentNumber": pos_staged["segmentNumber"],
                    "label": pos_staged["label"],
                    "voxelCount": pos_staged["voxelCount"],
                    "volumeMm3": pos_staged["volumeMm3"],
                    "volumeMl": pos_staged["volumeMl"],
                    "geometricRatio": pos_ratio,
                    "geometricPercent": pos_pct,
                    "bboxIjk": pos_staged["bboxIjk"],
                    "logicalMaskSha256": pos_staged["logicalMaskSha256"],
                    "isEmpty": pos_staged["voxelCount"] == 0,
                },
                "negative": {
                    "segmentId": neg_staged["segmentId"],
                    "segmentNumber": neg_staged["segmentNumber"],
                    "label": neg_staged["label"],
                    "voxelCount": neg_staged["voxelCount"],
                    "volumeMm3": neg_staged["volumeMm3"],
                    "volumeMl": neg_staged["volumeMl"],
                    "geometricRatio": neg_ratio,
                    "geometricPercent": neg_pct,
                    "bboxIjk": neg_staged["bboxIjk"],
                    "logicalMaskSha256": neg_staged["logicalMaskSha256"],
                    "isEmpty": neg_staged["voxelCount"] == 0,
                },
                "computedAt": computed_at,
            }

            report_bytes = json.dumps(report_doc, indent=2, sort_keys=True).encode("utf-8")
            report_sha256 = _sha256_hex(report_bytes)
            output_dir.mkdir(parents=True, exist_ok=True)
            report_path = output_dir / STAGED_SPLIT_REPORT_FILENAME
            _atomic_write_bytes(report_path, report_bytes)
            created_staged_files.append(report_path)

            _progress(
                100,
                "staged",
                (
                    f"Split complete: positive={pos_voxel_count}, negative={neg_voxel_count}, "
                    f"onPlane={on_plane_voxel_count}, source={source_voxel_count}."
                ),
            )
            _log(
                f"[spatial-worker] spatial.splitByPlane done "
                f"pos={pos_voxel_count} neg={neg_voxel_count} src={source_voxel_count}"
            )

            return {
                "schemaVersion": SCHEMA_VERSION,
                "status": "ok",
                "algorithmId": SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
                "algorithmVersion": SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
                "affineDeterminant": _norm_zero(float(affine_det)),
                "voxelVolumeMm3": _round_volume(voxel_volume_mm3),
                "sourceVoxelCount": int(source_voxel_count),
                "plane": plane_def,
                "semantics": semantics,
                "conservation": conservation,
                "positiveSegment": pos_staged,
                "negativeSegment": neg_staged,
                "newSegmentOverlaps": new_overlaps,
                "stagedReportFileName": STAGED_SPLIT_REPORT_FILENAME,
                "stagedReportSha256": report_sha256,
                "stagedReportByteLength": len(report_bytes),
                "computedAt": computed_at,
            }
    except SpatialSplitError:
        _cleanup_created_files(output_dir, created_staged_files)
        raise
    except SpatialBooleanError as exc:
        _cleanup_created_files(output_dir, created_staged_files)
        raise SpatialSplitError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc
    except MaskCodecError as exc:
        _cleanup_created_files(output_dir, created_staged_files)
        raise SpatialSplitError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc
    except Exception:
        _cleanup_created_files(output_dir, created_staged_files)
        raise
