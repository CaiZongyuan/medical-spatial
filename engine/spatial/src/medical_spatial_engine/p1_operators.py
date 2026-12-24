"""High-ROI P1 Deterministic Spatial Operators (Zero Extra Python Dependencies).

Uses strictly the locked stack (SimpleITK 2.5.8, NumPy 2.5.5, zstandard 0.26.0):
1. `segmentation.morphology`: physical-mm SDF dilate/erode/open/close via
   `sitk.SignedMaurerDistanceMap(..., useImageSpacing=True)` and `sitk.BinaryFillhole`
   with strict `roiIjk` & optional `roiPolygon` clipping.
2. `segmentation.filterIslands`: 6/18/26-connected component filtering
   (`keep-largest`, `keep-top-k`, `min-volume-mm3`) respecting optional `roiIjk`.
3. `segmentation.interpolate`: centroid-aligned 2D SDF interpolation along z/y/x
   with bit-for-bit key-slice preservation and strict `roiIjk` clipping.
4. `segmentation.regionGrow`: bounded `ConnectedThreshold` / `ConfidenceConnected`
   on calibrated physical intensities with hard `maxRadiusMm` distance envelope and
   `maxGrowthVoxels` leak-protection fuse (`LIMIT_EXCEEDED` / `LEAK_GUARD_TRIGGERED`).
5. `spatial.register`: multi-resolution deterministic Mattes Mutual Information
   3D Rigid (`Euler3DTransform`) / Affine (`AffineTransform`) registration returning
   canonical patient-LPS mm 4x4 `movingToFixedLPS` and `fixedToMovingLPS` matrices.
6. `vascular.territory`: physical-mm masked Voronoi territory partitioning via
   `sitk.DanielssonDistanceMap(useImageSpacing=True)` with exact organ volume
   conservation and optional medial-ridge Dijkstra centerline extraction.
"""

from __future__ import annotations

import datetime
import heapq
import json
import math
import pathlib
from collections.abc import Callable
from typing import Any

import numpy as np

from .annotation import (
    AnnotationError,
    _classify_overlap_relation,
    _compute_segmentation_logical_digest,
    _decode_segment_full_mask,
    _is_finite_number,
    _is_strict_int,
    evaluate_roi_polygon_membership,
)
from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    DTYPE_SPECS,
    SCHEMA_VERSION,
    GeometryValidationError,
    _decompose_orthogonal_affine,
    check_schema_version,
    invert_affine_4x4,
    validate_regular_grid,
)
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MaskCodecError,
    encode_mask_checkpoint,
)
from .seg_import import (
    compute_collection_content_digest_sha256,
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)
from .spatial_boolean import compare_regular_grids, label_connected_components_3d
from .spatial_compute import cleanup_staging_temp_files, resolve_worker_memory_budget

VALID_MORPHOLOGY_OPS = frozenset({"dilate", "erode", "open", "close", "fillHoles"})
VALID_FILL_HOLES_MODES = frozenset({"3d", "per-slice-axial"})
VALID_FILTER_MODES = frozenset({"keep-largest", "keep-top-k", "min-volume-mm3"})
VALID_CONNECTIVITIES = frozenset({6, 18, 26})
VALID_INTERP_AXES = frozenset({"z", "y", "x"})
VALID_REGION_GROW_METHODS = frozenset({"connected-threshold", "confidence-connected"})
VALID_COMBINE_MODES = frozenset({"union", "replace"})
VALID_REGISTER_TYPES = frozenset({"rigid", "affine"})

MAX_RADIUS_MM = 250.0
INVERSE_MATRIX_TOLERANCE = 1e-6


class P1OperatorError(Exception):
    """Structured path-redacted error for P1 deterministic spatial operators."""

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
            f"Spatial P1 operation failed with {code}.",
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


# =============================================================================
# Shared Spatial, Grid, Mask, Volume & Staging Helpers
# =============================================================================


def _round6(value: float) -> float:
    return _norm_zero(round(float(value), 6))


def _mat4_to_list(mat: np.ndarray) -> list[float]:
    return [_norm_zero(float(v)) for v in mat.reshape(16)]


def _check_p1_memory_budget(
    estimated_bytes: int,
    raw_limits: Any,
    *,
    context_label: str,
    extra_details: dict[str, Any] | None = None,
    suggestions: list[str] | None = None,
) -> None:
    """Enforce heavy-worker memory budget BEFORE allocating large 3D arrays / SimpleITK maps."""
    budget_bytes, reserved_bytes, available_heavy, _batch = resolve_worker_memory_budget(raw_limits)
    if estimated_bytes > available_heavy:
        raise P1OperatorError(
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
                "Reduce radiusMm, narrow roiIjk, or increase worker memory budget (maxMemoryBytes).",
            ],
        )


def _cap_safe_id(prefix: str, suffix: str, max_len: int = 256) -> str:
    candidate = f"{prefix}{suffix}"
    if len(candidate) <= max_len:
        return candidate
    keep = max(1, max_len - len(prefix))
    return f"{prefix}{suffix[:keep]}"


def _validate_grid_and_sitk(
    raw_grid: Any,
    label: str = "regularGrid",
) -> tuple[
    dict[str, Any],
    tuple[int, int, int],
    tuple[float, float, float],
    tuple[float, float, float],
    tuple[float, ...],
    np.ndarray,
    float,
]:
    try:
        validated = validate_regular_grid(raw_grid)
    except GeometryValidationError as exc:
        raise P1OperatorError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated["dimensionsXYZ"]]
    mat = np.asarray(validated["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(mat[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise P1OperatorError(
            "SPATIAL_MISMATCH",
            f"{label} voxelToWorld affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE", "gridLabel": label},
        )
    ok, origin, spacing, direction, reason = _decompose_orthogonal_affine(mat)
    if not ok or origin is None or spacing is None or direction is None:
        raise P1OperatorError(
            "SPATIAL_MISMATCH",
            f"{label} affine cannot be represented as an orthogonal SimpleITK grid: {reason or 'non-orthogonal axes'}.",
            details={"reason": "NON_ORTHOGONAL_GRID", "gridLabel": label},
        )
    canonical = {
        **raw_grid,
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in validated["voxelToWorld"]],
    }
    return canonical, (nx, ny, nz), origin, spacing, direction, mat, abs(det)


def _resolve_path_or_raise(
    raw_path: Any,
    label: str,
    *,
    allowed_root: Any,
    extra_root: Any,
    extra_root_label: str,
    must_exist: bool,
) -> pathlib.Path:
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"{label} must be a non-empty path.",
            details={"field": label},
        )
    extra: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(extra_root, str) and extra_root.strip():
        extra.append((extra_root_label, extra_root.strip()))
    try:
        resolved = _resolve_authorized_path(
            raw_path,
            allowed_root=allowed_root if isinstance(allowed_root, str) and allowed_root.strip() else None,
            label=label,
            extra_roots=extra or None,
        )
    except DicomDecodeError as exc:
        raise P1OperatorError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc
    if must_exist and not resolved.is_file():
        raise P1OperatorError(
            "RESOURCE_NOT_FOUND",
            f"{label} does not exist as a readable file.",
            details={"field": label},
        )
    return resolved


def _validate_roi_ijk(
    roi_ijk: Any,
    nx: int,
    ny: int,
    nz: int,
) -> tuple[int, int, int, int, int, int] | None:
    if roi_ijk is None:
        return None
    if (
        not isinstance(roi_ijk, (list, tuple))
        or len(roi_ijk) != 6
        or not all(_is_strict_int(v) for v in roi_ijk)
    ):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "roiIjk must be a 6-integer half-open tuple [x0, x1, y0, y1, z0, z1].",
            details={"field": "roiIjk", "reason": "INVALID_ROI_BOUNDS"},
        )
    rx0, rx1, ry0, ry1, rz0, rz1 = [int(v) for v in roi_ijk]
    if not (0 <= rx0 < rx1 <= nx and 0 <= ry0 < ry1 <= ny and 0 <= rz0 < rz1 <= nz):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"roiIjk {[rx0, rx1, ry0, ry1, rz0, rz1]} falls outside grid bounds {[nx, ny, nz]}.",
            details={
                "field": "roiIjk",
                "reason": "INVALID_ROI_BOUNDS",
                "roiIjk": [rx0, rx1, ry0, ry1, rz0, rz1],
                "dimensionsXYZ": [nx, ny, nz],
            },
        )
    return rx0, rx1, ry0, ry1, rz0, rz1


def _build_roi_mask(
    shape_zyx: tuple[int, int, int],
    v2w: np.ndarray,
    roi_tuple: tuple[int, int, int, int, int, int] | None,
    roi_polygon: dict[str, Any] | None,
) -> np.ndarray | None:
    """Build exact boolean mask of voxels allowed to mutate under roiIjk & optional roiPolygon."""
    if roi_tuple is None and roi_polygon is None:
        return None
    nz, ny, nx = shape_zyx
    if roi_tuple is not None:
        rx0, rx1, ry0, ry1, rz0, rz1 = roi_tuple
    else:
        rx0, rx1, ry0, ry1, rz0, rz1 = 0, nx, 0, ny, 0, nz

    roi_mask = np.zeros((nz, ny, nx), dtype=bool)
    roi_mask[rz0:rz1, ry0:ry1, rx0:rx1] = True

    if roi_polygon is None:
        return roi_mask

    cz, cy, cx = np.nonzero(roi_mask)
    try:
        inside = evaluate_roi_polygon_membership(
            v2w=v2w,
            cx=cx,
            cy=cy,
            cz=cz,
            roi_polygon=roi_polygon,
        )
    except AnnotationError as exc:
        raise P1OperatorError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    out_mask = np.zeros((nz, ny, nx), dtype=bool)
    if cz.size > 0 and np.any(inside):
        out_mask[cz[inside], cy[inside], cx[inside]] = True
    return out_mask


def _decode_segment_mask(
    seg: dict[str, Any],
    *,
    allowed_root: Any,
    allowed_input_root: Any,
) -> np.ndarray:
    try:
        return _decode_segment_full_mask(
            seg["checkpointIndex"],
            seg.get("checkpointPayloadPath"),
            allowed_root=allowed_root,
            allowed_input_root=allowed_input_root,
        )
    except AnnotationError as exc:
        raise P1OperatorError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _stage_updated_segment(
    *,
    canonical_grid: dict[str, Any],
    voxel_volume_mm3: float,
    seg_meta: dict[str, Any],
    before_mask: np.ndarray,
    after_mask: np.ndarray,
    other_segments: list[dict[str, Any]],
    existing_overlap_summary: list[dict[str, Any]],
    output_dir: pathlib.Path,
    allowed_root: Any,
    allowed_input_root: Any,
    skip_stage_on_no_change: bool = False,
    staged_filename_prefix: str = "p1",
) -> dict[str, Any]:
    """Encode D05 checkpoint, recompute digests and pairwise overlaps for one mutated segment."""
    seg_id = str(seg_meta["segmentId"])
    seg_num = int(seg_meta["segmentNumber"])
    label = str(seg_meta["label"])
    category = seg_meta.get("segmentedPropertyCategory")
    prop_type = seg_meta.get("segmentedPropertyType")

    before_u8 = (before_mask > 0).astype(np.uint8, copy=False)
    after_u8 = (after_mask > 0).astype(np.uint8, copy=False)
    xor_mask = np.bitwise_xor(before_u8, after_u8)
    changed = bool(np.any(xor_mask))
    added_voxels = int(np.count_nonzero((before_u8 == 0) & (after_u8 > 0)))
    removed_voxels = int(np.count_nonzero((before_u8 > 0) & (after_u8 == 0)))
    changed_slices = [int(z) for z in np.flatnonzero(np.any(xor_mask, axis=(1, 2))).tolist()]

    voxel_count_before = int(np.count_nonzero(before_u8))
    voxel_count_after = int(np.count_nonzero(after_u8))
    vol_mm3 = voxel_count_after * voxel_volume_mm3
    vol_ml = vol_mm3 / 1000.0
    non_empty_slices = [int(z) for z in np.flatnonzero(np.any(after_u8, axis=(1, 2))).tolist()]

    slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(after_u8)
    obj_digest = compute_object_digest_sha256(
        regular_grid=canonical_grid,
        segment_id=seg_id,
        segment_number=seg_num,
        label=label,
        category=category,
        prop_type=prop_type,
        slice_digests=slice_digests,
    )

    try:
        ckpt_manifest, ckpt_payload = encode_mask_checkpoint(
            after_u8,
            reference_grid=canonical_grid,
            segment_number=seg_num,
            segment_label=label,
            codec=DEFAULT_MASK_CODEC,
            compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
            chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
        )
    except MaskCodecError as exc:
        raise P1OperatorError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    staged_ckpt_name: str | None = None
    ckpt_sha: str | None = None
    ckpt_byte_len = 0
    if not ckpt_manifest["empty"] and (changed or not skip_stage_on_no_change):
        output_dir.mkdir(parents=True, exist_ok=True)
        staged_ckpt_name = f"{staged_filename_prefix}_ckpt_seg_{seg_num}.d05.bin"
        ckpt_sha = _atomic_write_bytes(output_dir / staged_ckpt_name, ckpt_payload)
        ckpt_byte_len = len(ckpt_payload)

    updated_segment: dict[str, Any] = {
        "segmentId": seg_id,
        "segmentNumber": seg_num,
        "label": label,
        "voxelCount": voxel_count_after,
        "volumeMm3": _round6(vol_mm3),
        "volumeMl": _round6(vol_ml),
        "bboxIjk": ckpt_manifest["bboxXYZ"],
        "nonEmptySlices": non_empty_slices,
        "nonEmptySliceCount": len(non_empty_slices),
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_sha,
        "objectDigestSha256": obj_digest,
        "checkpointIndex": ckpt_manifest,
        "stagedCheckpointFileName": staged_ckpt_name,
        "checkpointFileSha256": ckpt_sha,
        "checkpointFileByteLength": ckpt_byte_len,
    }

    # Recompute pairwise overlaps involving targetSegment + preserve unaffected pairs
    preserved_overlaps = [
        ov
        for ov in existing_overlap_summary
        if seg_id not in (str(ov["segmentIds"][0]), str(ov["segmentIds"][1]))
    ]
    new_overlaps: list[dict[str, Any]] = []
    all_records_for_digest: list[dict[str, Any]] = [
        {
            "segmentId": seg_id,
            "segmentNumber": seg_num,
            "label": label,
            "logicalMaskSha256": logical_sha,
            "objectDigestSha256": obj_digest,
        }
    ]
    for other in other_segments:
        o_id = str(other["segmentId"])
        o_num = int(other["segmentNumber"])
        o_label = str(other["label"])
        o_cnt = int(other.get("voxelCount", 0))
        all_records_for_digest.append(
            {
                "segmentId": o_id,
                "segmentNumber": o_num,
                "label": o_label,
                "logicalMaskSha256": str(other["logicalMaskSha256"]),
                "objectDigestSha256": str(other["objectDigestSha256"]),
            }
        )
        if voxel_count_after == 0 or o_cnt == 0 or other.get("checkpointIndex", {}).get("empty"):
            ov_count = 0
        else:
            o_mask = _decode_segment_mask(
                other, allowed_root=allowed_root, allowed_input_root=allowed_input_root
            )
            ov_count = int(np.count_nonzero((after_u8 > 0) & (o_mask > 0)))
        ov_mm3 = ov_count * voxel_volume_mm3
        ov_ml = ov_mm3 / 1000.0
        if seg_num <= o_num:
            pair_ids = [seg_id, o_id]
            pair_nums = [seg_num, o_num]
            pair_labels = [label, o_label]
            relation = _classify_overlap_relation(ov_count, voxel_count_after, o_cnt)
        else:
            pair_ids = [o_id, seg_id]
            pair_nums = [o_num, seg_num]
            pair_labels = [o_label, label]
            relation = _classify_overlap_relation(ov_count, o_cnt, voxel_count_after)
        new_overlaps.append(
            {
                "segmentIds": pair_ids,
                "segmentNumbers": pair_nums,
                "segmentLabels": pair_labels,
                "overlapVoxelCount": ov_count,
                "overlapVolumeMm3": _round6(ov_mm3),
                "overlapVolumeMl": _round6(ov_ml),
                "relation": relation,
            }
        )

    overlap_summary = sorted(
        preserved_overlaps + new_overlaps,
        key=lambda e: (int(e["segmentNumbers"][0]), int(e["segmentNumbers"][1])),
    )
    content_digest = compute_collection_content_digest_sha256(
        regular_grid=canonical_grid,
        segments=all_records_for_digest,
    )
    seg_logical_digest = _compute_segmentation_logical_digest(
        canonical_grid, all_records_for_digest
    )

    return {
        "changed": changed,
        "addedVoxelCount": added_voxels,
        "removedVoxelCount": removed_voxels,
        "voxelCountBefore": voxel_count_before,
        "voxelCountAfter": voxel_count_after,
        "changedSlices": changed_slices,
        "updatedSegment": updated_segment,
        "overlapSummary": overlap_summary,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": seg_logical_digest,
    }


def _load_calibrated_volume_float32(
    vol_spec: dict[str, Any],
    *,
    allowed_root: Any,
    allowed_input_root: Any,
    crop_ijk: tuple[int, int, int, int, int, int] | None = None,
    label: str = "volume",
) -> tuple[
    np.ndarray,
    dict[str, Any],
    tuple[int, int, int],
    tuple[float, float, float],
    tuple[float, float, float],
    tuple[float, ...],
    np.ndarray,
]:
    if not isinstance(vol_spec, dict):
        raise P1OperatorError("INVALID_ARGUMENT", f"{label} must be an object.")
    canonical_grid, dims, origin, spacing, direction, mat, _vol = _validate_grid_and_sitk(
        vol_spec.get("regularGrid"), label=f"{label}.regularGrid"
    )
    nx, ny, nz = dims
    dtype_str = str(canonical_grid["dtype"])
    np_scalar, item_bytes = DTYPE_SPECS[dtype_str]
    np_dtype = np.dtype(np_scalar).newbyteorder("<")
    expected_bytes = nx * ny * nz * int(item_bytes)

    vol_path = _resolve_path_or_raise(
        vol_spec.get("volumePath"),
        f"{label}.volumePath",
        allowed_root=allowed_root,
        extra_root=allowed_input_root,
        extra_root_label="allowedInputRoot",
        must_exist=True,
    )
    actual_bytes = vol_path.stat().st_size
    if actual_bytes != expected_bytes:
        raise P1OperatorError(
            "CORRUPT_ASSET",
            f"{label} raw binary size {actual_bytes} does not match expected {expected_bytes} bytes.",
            details={"expectedBytes": expected_bytes, "actualBytes": actual_bytes},
        )

    mm = np.memmap(vol_path, dtype=np_dtype, mode="r", shape=(nz, ny, nx), order="C")
    try:
        if crop_ijk is not None:
            cx0, cx1, cy0, cy1, cz0, cz1 = crop_ijk
            arr = np.array(mm[cz0:cz1, cy0:cy1, cx0:cx1], dtype=np.float32, copy=True)
            z_start = cz0
        else:
            arr = np.array(mm, dtype=np.float32, copy=True)
            z_start = 0
    finally:
        del mm

    slice_rescale = vol_spec.get("sliceRescale")
    if isinstance(slice_rescale, list) and len(slice_rescale) > 0:
        rescale_by_z: dict[int, tuple[float, float]] = {}
        for item in slice_rescale:
            if isinstance(item, dict) and _is_strict_int(item.get("zIndex")):
                rescale_by_z[int(item["zIndex"])] = (
                    float(item.get("slope", 1.0)),
                    float(item.get("intercept", 0.0)),
                )
        for local_z in range(arr.shape[0]):
            slope, intercept = rescale_by_z.get(z_start + local_z, (1.0, 0.0))
            if slope != 1.0 or intercept != 0.0:
                arr[local_z] = arr[local_z] * slope + intercept
    else:
        slope = float(vol_spec.get("rescaleSlope", 1.0))
        intercept = float(vol_spec.get("rescaleIntercept", 0.0))
        if slope != 1.0 or intercept != 0.0:
            arr = arr * slope + intercept

    return arr, canonical_grid, dims, origin, spacing, direction, mat


# =============================================================================
# 1. Physical-mm SDF Morphology (segmentation.morphology)
# =============================================================================


def _sdf_dilate_3d(
    mask_zyx: np.ndarray,
    spacing: tuple[float, float, float],
    radius_mm: float,
) -> np.ndarray:
    if not np.any(mask_zyx):
        return np.zeros_like(mask_zyx, dtype=np.uint8)
    import SimpleITK as sitk

    img = sitk.GetImageFromArray((mask_zyx > 0).astype(np.uint8, copy=False))
    img.SetSpacing(spacing)
    sdf = sitk.SignedMaurerDistanceMap(
        img, insideIsPositive=False, squaredDistance=False, useImageSpacing=True
    )
    sdf_arr = sitk.GetArrayFromImage(sdf)
    return (sdf_arr <= radius_mm + 1e-6).astype(np.uint8)


def _sdf_erode_3d(
    mask_zyx: np.ndarray,
    spacing: tuple[float, float, float],
    radius_mm: float,
) -> np.ndarray:
    if not np.any(mask_zyx):
        return np.zeros_like(mask_zyx, dtype=np.uint8)
    inv = (mask_zyx == 0).astype(np.uint8)
    if not np.any(inv):
        # Entire volume is foreground; no background voxels to erode from.
        return np.ones_like(mask_zyx, dtype=np.uint8)
    import SimpleITK as sitk

    inv_img = sitk.GetImageFromArray(inv)
    inv_img.SetSpacing(spacing)
    # Distance from each foreground voxel to nearest background voxel (exact mm).
    bg_dist = sitk.GetArrayFromImage(
        sitk.SignedMaurerDistanceMap(
            inv_img, insideIsPositive=False, squaredDistance=False, useImageSpacing=True
        )
    )
    return (bg_dist > radius_mm + 1e-6).astype(np.uint8)


def _apply_morphology_3d(
    mask_zyx: np.ndarray,
    spacing: tuple[float, float, float],
    operation: str,
    radius_mm: float | None,
    fill_holes_mode: str,
    raw_limits: Any = None,
) -> np.ndarray:
    if not np.any(mask_zyx):
        return np.zeros_like(mask_zyx, dtype=np.uint8)

    nz, ny, nx = mask_zyx.shape
    fz, fy, fx = np.nonzero(mask_zyx)
    bx0, bx1 = int(fx.min()), int(fx.max()) + 1
    by0, by1 = int(fy.min()), int(fy.max()) + 1
    bz0, bz1 = int(fz.min()), int(fz.max()) + 1

    if operation == "fillHoles":
        import SimpleITK as sitk

        # Include a 1-voxel margin where available inside the volume so exterior connectivity is preserved.
        cx0, cx1 = max(0, bx0 - 1), min(nx, bx1 + 1)
        cy0, cy1 = max(0, by0 - 1), min(ny, by1 + 1)
        cz0, cz1 = max(0, bz0 - 1), min(nz, bz1 + 1)
        crop_voxels = (cx1 - cx0) * (cy1 - cy0) * (cz1 - cz0)
        _check_p1_memory_budget(
            crop_voxels * 6,
            raw_limits,
            context_label=f"segmentation.morphology (fillHoles {cx1 - cx0}x{cy1 - cy0}x{cz1 - cz0})",
            extra_details={"operation": operation},
        )
        crop = (mask_zyx[cz0:cz1, cy0:cy1, cx0:cx1] > 0).astype(np.uint8, copy=False)
        out = np.zeros_like(mask_zyx, dtype=np.uint8)
        if fill_holes_mode == "per-slice-axial":
            out_crop = np.zeros_like(crop, dtype=np.uint8)
            for z in range(crop.shape[0]):
                plane = crop[z]
                if np.any(plane):
                    img2d = sitk.GetImageFromArray(plane)
                    filled = sitk.BinaryFillhole(img2d, fullyConnected=False, foregroundValue=1)
                    out_crop[z] = (sitk.GetArrayFromImage(filled) > 0).astype(np.uint8)
            out[cz0:cz1, cy0:cy1, cx0:cx1] = out_crop
            return out
        img = sitk.GetImageFromArray(crop)
        img.SetSpacing(spacing)
        filled = sitk.BinaryFillhole(img, fullyConnected=False, foregroundValue=1)
        out[cz0:cz1, cy0:cy1, cx0:cx1] = (sitk.GetArrayFromImage(filled) > 0).astype(np.uint8)
        return out

    assert radius_mm is not None and radius_mm > 0.0
    pad_x = int(math.ceil(radius_mm / spacing[0])) + 1
    pad_y = int(math.ceil(radius_mm / spacing[1])) + 1
    pad_z = int(math.ceil(radius_mm / spacing[2])) + 1

    if operation == "close":
        # Bound padding strictly around the foreground's tight bbox (NOT the entire volume!).
        # Zero-padding beyond the tight bbox guarantees strict extensivity (close(M) >= M) even at FOV borders.
        work_x = (bx1 - bx0) + 2 * pad_x
        work_y = (by1 - by0) + 2 * pad_y
        work_z = (bz1 - bz0) + 2 * pad_z
        estimated_bytes = work_x * work_y * work_z * 12
        _check_p1_memory_budget(
            estimated_bytes,
            raw_limits,
            context_label=f"segmentation.morphology (close {work_x}x{work_y}x{work_z})",
            extra_details={"operation": operation, "radiusMm": radius_mm, "workDimsXYZ": [work_x, work_y, work_z]},
        )
        tight_crop = (mask_zyx[bz0:bz1, by0:by1, bx0:bx1] > 0).astype(np.uint8, copy=False)
        padded = np.pad(
            tight_crop,
            ((pad_z, pad_z), (pad_y, pad_y), (pad_x, pad_x)),
            mode="constant",
            constant_values=0,
        )
        dilated = _sdf_dilate_3d(padded, spacing, radius_mm)
        eroded = _sdf_erode_3d(dilated, spacing, radius_mm)
        out = np.zeros_like(mask_zyx, dtype=np.uint8)
        out[bz0:bz1, by0:by1, bx0:bx1] = eroded[
            pad_z : pad_z + (bz1 - bz0),
            pad_y : pad_y + (by1 - by0),
            pad_x : pad_x + (bx1 - bx0),
        ]
        return out

    # For dilate / erode / open, the tight foreground bbox expanded by pad and clamped to volume bounds is exact!
    cx0, cx1 = max(0, bx0 - pad_x), min(nx, bx1 + pad_x)
    cy0, cy1 = max(0, by0 - pad_y), min(ny, by1 + pad_y)
    cz0, cz1 = max(0, bz0 - pad_z), min(nz, bz1 + pad_z)
    work_voxels = (cx1 - cx0) * (cy1 - cy0) * (cz1 - cz0)
    _check_p1_memory_budget(
        work_voxels * 12,
        raw_limits,
        context_label=f"segmentation.morphology ({operation} {cx1 - cx0}x{cy1 - cy0}x{cz1 - cz0})",
        extra_details={"operation": operation, "radiusMm": radius_mm, "workDimsXYZ": [cx1 - cx0, cy1 - cy0, cz1 - cz0]},
    )
    crop = (mask_zyx[cz0:cz1, cy0:cy1, cx0:cx1] > 0).astype(np.uint8, copy=False)
    if operation == "dilate":
        res_crop = _sdf_dilate_3d(crop, spacing, radius_mm)
    elif operation == "erode":
        res_crop = _sdf_erode_3d(crop, spacing, radius_mm)
    elif operation == "open":
        eroded = _sdf_erode_3d(crop, spacing, radius_mm)
        res_crop = _sdf_dilate_3d(eroded, spacing, radius_mm)
    else:
        raise P1OperatorError("INVALID_ARGUMENT", f"Unsupported morphology operation '{operation}'.")

    out = np.zeros_like(mask_zyx, dtype=np.uint8)
    out[cz0:cz1, cy0:cy1, cx0:cx1] = res_crop
    return out


def run_segmentation_morphology_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute `segmentation.morphology` with physical-mm SDF and strict ROI clipping."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise P1OperatorError(exc.code, exc.message, details=exc.details) from exc

    operation = payload.get("operation")
    if not isinstance(operation, str) or operation not in VALID_MORPHOLOGY_OPS:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Unsupported morphology operation '{operation}'; expected one of {sorted(VALID_MORPHOLOGY_OPS)}.",
            details={"field": "operation"},
        )

    raw_radius = payload.get("radiusMm")
    radius_mm: float | None = None
    if operation != "fillHoles":
        if not _is_finite_number(raw_radius) or float(raw_radius) <= 0.0 or float(raw_radius) > MAX_RADIUS_MM:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                f"radiusMm must be a finite number in (0, {MAX_RADIUS_MM}] for '{operation}'.",
                details={"field": "radiusMm"},
            )
        radius_mm = float(raw_radius)
    elif raw_radius is not None:
        if not _is_finite_number(raw_radius) or float(raw_radius) < 0.0 or float(raw_radius) > MAX_RADIUS_MM:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                f"radiusMm must be a non-negative finite number <= {MAX_RADIUS_MM} when provided.",
                details={"field": "radiusMm"},
            )
        radius_mm = float(raw_radius)

    fill_holes_mode = payload.get("fillHolesMode", "3d")
    if not isinstance(fill_holes_mode, str) or fill_holes_mode not in VALID_FILL_HOLES_MODES:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"fillHolesMode must be '3d' or 'per-slice-axial' (got '{fill_holes_mode}').",
            details={"field": "fillHolesMode"},
        )

    canonical_grid, (nx, ny, nz), _origin, spacing, _dir, v2w, voxel_vol = _validate_grid_and_sitk(
        payload.get("regularGrid")
    )
    target_segment = payload.get("targetSegment")
    if not isinstance(target_segment, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "targetSegment must be an object.")

    roi_tuple = _validate_roi_ijk(payload.get("roiIjk"), nx, ny, nz)
    roi_polygon = payload.get("roiPolygon") if isinstance(payload.get("roiPolygon"), dict) else None
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_or_raise(
        payload.get("outputDir"),
        "outputDir",
        allowed_root=allowed_root,
        extra_root=allowed_output_root,
        extra_root_label="allowedOutputRoot",
        must_exist=False,
    )

    if emit_progress:
        emit_progress(15, "decoding", f"Decoding target mask for morphology '{operation}'.")

    before_mask = _decode_segment_mask(
        target_segment, allowed_root=allowed_root, allowed_input_root=allowed_input_root
    )
    if is_cancelled and is_cancelled():
        raise P1OperatorError("CANCELLED", "segmentation.morphology cancelled before compute.")

    if emit_progress:
        emit_progress(45, "computing", f"Executing physical-mm SDF morphology '{operation}'.")

    morphed = _apply_morphology_3d(
        before_mask,
        spacing,
        operation,
        radius_mm,
        fill_holes_mode,
        raw_limits=payload.get("limits"),
    )
    roi_mask = _build_roi_mask((nz, ny, nx), v2w, roi_tuple, roi_polygon)
    if roi_mask is not None:
        after_mask = before_mask.copy()
        after_mask[roi_mask] = morphed[roi_mask]
    else:
        after_mask = morphed

    if is_cancelled and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise P1OperatorError("CANCELLED", "segmentation.morphology cancelled before staging.")

    if emit_progress:
        emit_progress(80, "encoding", "Encoding D05 checkpoint for morphology result.")

    staged = _stage_updated_segment(
        canonical_grid=canonical_grid,
        voxel_volume_mm3=voxel_vol,
        seg_meta=target_segment,
        before_mask=before_mask,
        after_mask=after_mask,
        other_segments=list(payload.get("otherSegments") or []),
        existing_overlap_summary=list(payload.get("existingOverlapSummary") or []),
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        skip_stage_on_no_change=bool(payload.get("skipStageOnNoChange", False)),
        staged_filename_prefix="morph",
    )

    if emit_stderr:
        emit_stderr(
            f"[spatial-worker] segmentation.morphology op={operation} radiusMm={radius_mm} "
            f"before={staged['voxelCountBefore']} after={staged['voxelCountAfter']}"
        )
    if emit_progress:
        emit_progress(100, "staged", "Morphology result staged.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "operation": operation,
        "radiusMm": radius_mm,
        "fillHolesMode": fill_holes_mode if operation == "fillHoles" else None,
        "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
        **staged,
    }


# =============================================================================
# 2. Connected Component Filtering (segmentation.filterIslands)
# =============================================================================


_CONNECTIVITY_INT_TO_RULE: dict[int, str] = {
    6: "6-face",
    18: "18-edge",
    26: "26-corner",
}


def _label_connected_components_3d(mask_zyx: np.ndarray, connectivity: int) -> np.ndarray:
    """Delegate 6/18/26-connected labeling to the shared spatial_boolean implementation."""
    rule = _CONNECTIVITY_INT_TO_RULE.get(connectivity)
    if rule is None:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Unsupported connectivity {connectivity}; expected 6, 18, or 26.",
            details={"field": "connectivity"},
        )
    return label_connected_components_3d(mask_zyx, rule)


def run_segmentation_filter_islands_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute `segmentation.filterIslands` with deterministic ranking and strict ROI preservation."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise P1OperatorError(exc.code, exc.message, details=exc.details) from exc

    mode = payload.get("mode")
    if not isinstance(mode, str) or mode not in VALID_FILTER_MODES:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Unsupported filterIslands mode '{mode}'; expected one of {sorted(VALID_FILTER_MODES)}.",
            details={"field": "mode"},
        )

    top_k = payload.get("topK")
    if mode == "keep-top-k":
        if not _is_strict_int(top_k) or int(top_k) < 1:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "topK must be an integer >= 1 when mode is 'keep-top-k'.",
                details={"field": "topK"},
            )
        top_k = int(top_k)

    min_volume_mm3 = payload.get("minVolumeMm3")
    if mode == "min-volume-mm3":
        if not _is_finite_number(min_volume_mm3) or float(min_volume_mm3) <= 0.0:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "minVolumeMm3 must be a positive finite number when mode is 'min-volume-mm3'.",
                details={"field": "minVolumeMm3"},
            )
        min_volume_mm3 = float(min_volume_mm3)

    connectivity = payload.get("connectivity", 26)
    if not _is_strict_int(connectivity) or int(connectivity) not in VALID_CONNECTIVITIES:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"connectivity must be 6, 18, or 26 (got {connectivity!r}).",
            details={"field": "connectivity"},
        )
    connectivity = int(connectivity)

    canonical_grid, (nx, ny, nz), _origin, _spacing, _dir, v2w, voxel_vol = _validate_grid_and_sitk(
        payload.get("regularGrid")
    )
    target_segment = payload.get("targetSegment")
    if not isinstance(target_segment, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "targetSegment must be an object.")

    roi_tuple = _validate_roi_ijk(payload.get("roiIjk"), nx, ny, nz)
    roi_polygon = payload.get("roiPolygon") if isinstance(payload.get("roiPolygon"), dict) else None
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_or_raise(
        payload.get("outputDir"),
        "outputDir",
        allowed_root=allowed_root,
        extra_root=allowed_output_root,
        extra_root_label="allowedOutputRoot",
        must_exist=False,
    )

    if emit_progress:
        emit_progress(15, "decoding", "Decoding target mask for island filtering.")
    before_mask = _decode_segment_mask(
        target_segment, allowed_root=allowed_root, allowed_input_root=allowed_input_root
    )
    if is_cancelled and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise P1OperatorError("CANCELLED", "segmentation.filterIslands cancelled before compute.")

    roi_mask = _build_roi_mask((nz, ny, nx), v2w, roi_tuple, roi_polygon)
    work_mask = np.where(roi_mask, before_mask, 0).astype(np.uint8) if roi_mask is not None else before_mask

    kept_comp_count = 0
    removed_comp_count = 0
    kept_voxels = 0
    removed_voxels = 0
    filtered_work = np.zeros_like(work_mask, dtype=np.uint8)

    if np.any(work_mask):
        fz, fy, fx = np.nonzero(work_mask)
        bx0, bx1 = int(fx.min()), int(fx.max()) + 1
        by0, by1 = int(fy.min()), int(fy.max()) + 1
        bz0, bz1 = int(fz.min()), int(fz.max()) + 1
        crop_voxels = (bx1 - bx0) * (by1 - by0) * (bz1 - bz0)
        _check_p1_memory_budget(
            crop_voxels * (10 if connectivity == 18 else 6),
            payload.get("limits"),
            context_label=f"segmentation.filterIslands ({connectivity}-conn {bx1 - bx0}x{by1 - by0}x{bz1 - bz0})",
            extra_details={"connectivity": connectivity},
        )

        if emit_progress:
            emit_progress(45, "labeling", f"Labeling {connectivity}-connected components.")

        work_crop = work_mask[bz0:bz1, by0:by1, bx0:bx1]
        labels_crop = _label_connected_components_3d(work_crop, connectivity)
        max_lbl = int(labels_crop.max())

        if max_lbl > 0:
            import SimpleITK as sitk

            # Single-pass O(N) C++ extraction of exact counts and bounding boxes (no O(K*N) scan!).
            lss = sitk.LabelShapeStatisticsImageFilter()
            lss.Execute(sitk.GetImageFromArray(labels_crop))
            comp_stats: list[tuple[int, tuple[int, int, int, int, int, int], int]] = []
            for lbl in lss.GetLabels():
                lbl_int = int(lbl)
                cnt = int(lss.GetNumberOfPixels(lbl_int))
                if cnt <= 0:
                    continue
                lx0, ly0, lz0, sx, sy, sz = lss.GetBoundingBox(lbl_int)
                bbox = (
                    bx0 + int(lx0),
                    bx0 + int(lx0) + int(sx),
                    by0 + int(ly0),
                    by0 + int(ly0) + int(sy),
                    bz0 + int(lz0),
                    bz0 + int(lz0) + int(sz),
                )
                comp_stats.append((cnt, bbox, lbl_int))

            comp_stats.sort(key=lambda item: (-item[0], item[1]))

            if mode == "keep-largest":
                selected = comp_stats[:1]
            elif mode == "keep-top-k":
                selected = comp_stats[: int(top_k)]
            else:
                assert min_volume_mm3 is not None
                selected = [c for c in comp_stats if (c[0] * voxel_vol) >= min_volume_mm3 - 1e-9]

            kept_labels = {c[2] for c in selected}
            for cnt, _bbox, lbl_int in comp_stats:
                if lbl_int in kept_labels:
                    kept_comp_count += 1
                    kept_voxels += cnt
                else:
                    removed_comp_count += 1
                    removed_voxels += cnt

            if kept_labels:
                keep_lut = np.zeros(max_lbl + 1, dtype=np.uint8)
                for kl in kept_labels:
                    keep_lut[kl] = 1
                filtered_work[bz0:bz1, by0:by1, bx0:bx1] = keep_lut[labels_crop]

    if is_cancelled and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise P1OperatorError("CANCELLED", "segmentation.filterIslands cancelled before staging.")

    if roi_mask is not None:
        after_mask = before_mask.copy()
        after_mask[roi_mask] = filtered_work[roi_mask]
    else:
        after_mask = filtered_work

    if emit_progress:
        emit_progress(80, "encoding", "Encoding D05 checkpoint for filtered mask.")

    staged = _stage_updated_segment(
        canonical_grid=canonical_grid,
        voxel_volume_mm3=voxel_vol,
        seg_meta=target_segment,
        before_mask=before_mask,
        after_mask=after_mask,
        other_segments=list(payload.get("otherSegments") or []),
        existing_overlap_summary=list(payload.get("existingOverlapSummary") or []),
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        skip_stage_on_no_change=bool(payload.get("skipStageOnNoChange", False)),
        staged_filename_prefix="islands",
    )

    kept_vol_ml = _round6((kept_voxels * voxel_vol) / 1000.0)
    removed_vol_ml = _round6((removed_voxels * voxel_vol) / 1000.0)

    if emit_stderr:
        emit_stderr(
            f"[spatial-worker] segmentation.filterIslands mode={mode} conn={connectivity} "
            f"kept={kept_comp_count}({kept_voxels}) removed={removed_comp_count}({removed_voxels})"
        )
    if emit_progress:
        emit_progress(100, "staged", "Connected component filtering complete.")

    return {
        **staged,
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "mode": mode,
        "connectivity": connectivity,
        "keptComponentCount": kept_comp_count,
        "removedComponentCount": removed_comp_count,
        "keptVoxelCount": kept_voxels,
        "removedVoxelCount": removed_voxels,
        "keptVolumeMl": kept_vol_ml,
        "removedVolumeMl": removed_vol_ml,
        "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
    }


# =============================================================================
# 3. Sparse Key-Slice Interpolation (segmentation.interpolate)
# =============================================================================


def _compute_symmetric_2d_sdf(
    slice_2d: np.ndarray,
    spacing_col_row: tuple[float, float],
) -> Any:
    """Compute centered 2D physical SDF (negative inside, positive outside, 0 at true boundary)."""
    import SimpleITK as sitk

    u8 = (slice_2d > 0).astype(np.uint8, copy=False)
    img = sitk.GetImageFromArray(u8)
    img.SetSpacing(spacing_col_row)
    if not np.any(u8):
        out = sitk.GetImageFromArray(np.full(u8.shape, 1e6, dtype=np.float32))
        out.SetSpacing(spacing_col_row)
        return out
    inv = (u8 == 0).astype(np.uint8)
    if not np.any(inv):
        out = sitk.GetImageFromArray(np.full(u8.shape, -1e6, dtype=np.float32))
        out.SetSpacing(spacing_col_row)
        return out
    inv_img = sitk.GetImageFromArray(inv)
    inv_img.SetSpacing(spacing_col_row)
    d_pos = sitk.SignedMaurerDistanceMap(
        img, insideIsPositive=False, squaredDistance=False, useImageSpacing=True
    )
    d_neg = sitk.SignedMaurerDistanceMap(
        inv_img, insideIsPositive=False, squaredDistance=False, useImageSpacing=True
    )
    sdf = 0.5 * (sitk.Cast(d_pos, sitk.sitkFloat32) - sitk.Cast(d_neg, sitk.sitkFloat32))
    sdf.SetSpacing(spacing_col_row)
    return sdf


def _centroid_2d_mm(slice_2d: np.ndarray, spacing_col_row: tuple[float, float]) -> tuple[float, float]:
    rows, cols = np.nonzero(slice_2d > 0)
    return float(np.mean(cols)) * spacing_col_row[0], float(np.mean(rows)) * spacing_col_row[1]


def _extract_slice_along_axis(mask_zyx: np.ndarray, axis: str, idx: int) -> np.ndarray:
    if axis == "z":
        return mask_zyx[idx, :, :]
    if axis == "y":
        return mask_zyx[:, idx, :]
    return mask_zyx[:, :, idx]


def _write_slice_along_axis(mask_zyx: np.ndarray, axis: str, idx: int, plane_2d: np.ndarray) -> None:
    if axis == "z":
        mask_zyx[idx, :, :] = plane_2d
    elif axis == "y":
        mask_zyx[:, idx, :] = plane_2d
    else:
        mask_zyx[:, :, idx] = plane_2d


def run_segmentation_interpolate_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute `segmentation.interpolate` via centroid-aligned 2D SDF blending."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise P1OperatorError(exc.code, exc.message, details=exc.details) from exc

    axis = payload.get("axis", "z")
    if not isinstance(axis, str) or axis not in VALID_INTERP_AXES:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Unsupported interpolation axis '{axis}'; expected 'z', 'y', or 'x'.",
            details={"field": "axis"},
        )

    canonical_grid, (nx, ny, nz), _origin, spacing, _dir, v2w, voxel_vol = _validate_grid_and_sitk(
        payload.get("regularGrid")
    )
    axis_dim = nz if axis == "z" else ny if axis == "y" else nx
    # 2D slice shape: z -> (ny, nx) cols=x rows=y; y -> (nz, nx) cols=x rows=z; x -> (nz, ny) cols=y rows=z
    spacing_col_row = (
        (spacing[0], spacing[1])
        if axis == "z"
        else (spacing[0], spacing[2])
        if axis == "y"
        else (spacing[1], spacing[2])
    )

    target_segment = payload.get("targetSegment")
    if not isinstance(target_segment, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "targetSegment must be an object.")

    roi_tuple = _validate_roi_ijk(payload.get("roiIjk"), nx, ny, nz)
    roi_polygon = payload.get("roiPolygon") if isinstance(payload.get("roiPolygon"), dict) else None
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_or_raise(
        payload.get("outputDir"),
        "outputDir",
        allowed_root=allowed_root,
        extra_root=allowed_output_root,
        extra_root_label="allowedOutputRoot",
        must_exist=False,
    )

    if emit_progress:
        emit_progress(15, "decoding", "Decoding target mask for sparse key-slice interpolation.")

    before_mask = _decode_segment_mask(
        target_segment, allowed_root=allowed_root, allowed_input_root=allowed_input_root
    )
    roi_mask = _build_roi_mask((nz, ny, nx), v2w, roi_tuple, roi_polygon)

    axis_roi_lo, axis_roi_hi = (
        (roi_tuple[4], roi_tuple[5])
        if (roi_tuple is not None and axis == "z")
        else (roi_tuple[2], roi_tuple[3])
        if (roi_tuple is not None and axis == "y")
        else (roi_tuple[0], roi_tuple[1])
        if (roi_tuple is not None and axis == "x")
        else (0, axis_dim)
    )

    raw_key_slices = payload.get("keySlices")
    if raw_key_slices is not None:
        if not isinstance(raw_key_slices, list) or not all(_is_strict_int(k) for k in raw_key_slices):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "keySlices must be an array of zero-based integer slice indices.",
                details={"field": "keySlices"},
            )
        key_slices = sorted({int(k) for k in raw_key_slices})
        for k in key_slices:
            if k < 0 or k >= axis_dim:
                raise P1OperatorError(
                    "INVALID_ARGUMENT",
                    f"keySlice {k} is out of bounds for axis '{axis}' [0, {axis_dim}).",
                    details={"field": "keySlices", "sliceIndex": k},
                )
            if roi_tuple is not None and not (axis_roi_lo <= k < axis_roi_hi):
                raise P1OperatorError(
                    "PERMISSION_DENIED",
                    f"keySlice {k} on axis '{axis}' falls outside authorized roiIjk.",
                    details={"reason": "STROKE_OUT_OF_ROI", "sliceIndex": k},
                )
            sl = _extract_slice_along_axis(before_mask, axis, k)
            if roi_mask is not None:
                sl = np.where(_extract_slice_along_axis(roi_mask, axis, k), sl, 0)
            if not np.any(sl):
                raise P1OperatorError(
                    "INVALID_ARGUMENT",
                    f"Explicit keySlice {k} on axis '{axis}' contains zero foreground voxels.",
                    details={"field": "keySlices", "sliceIndex": k},
                )
    else:
        key_slices = []
        for k in range(axis_roi_lo, axis_roi_hi):
            sl = _extract_slice_along_axis(before_mask, axis, k)
            if roi_mask is not None:
                sl = np.where(_extract_slice_along_axis(roi_mask, axis, k), sl, 0)
            if np.any(sl):
                key_slices.append(k)

    if len(key_slices) < 2:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Sparse key-slice interpolation requires at least 2 non-empty key slices along '{axis}' (found {len(key_slices)}).",
            details={"reason": "INSUFFICIENT_KEY_SLICES", "axis": axis, "keySliceCount": len(key_slices)},
        )

    if emit_progress:
        emit_progress(40, "interpolating", f"Interpolating between {len(key_slices)} key slices along '{axis}'.")

    _check_p1_memory_budget(
        nx * ny * nz * 3 + max(nx * ny, nx * nz, ny * nz) * 24,
        payload.get("limits"),
        context_label=f"segmentation.interpolate (axis={axis} {nx}x{ny}x{nz})",
        extra_details={"axis": axis},
    )

    import SimpleITK as sitk

    after_mask = before_mask.copy()
    interpolated_slice_count = 0

    for idx in range(len(key_slices) - 1):
        if is_cancelled and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise P1OperatorError("CANCELLED", "segmentation.interpolate cancelled during interpolation.")
        k0 = key_slices[idx]
        k1 = key_slices[idx + 1]
        if k1 - k0 < 2:
            continue

        sl0 = _extract_slice_along_axis(before_mask, axis, k0)
        sl1 = _extract_slice_along_axis(before_mask, axis, k1)
        if roi_mask is not None:
            sl0 = np.where(_extract_slice_along_axis(roi_mask, axis, k0), sl0, 0)
            sl1 = np.where(_extract_slice_along_axis(roi_mask, axis, k1), sl1, 0)

        sdf0_img = _compute_symmetric_2d_sdf(sl0, spacing_col_row)
        sdf1_img = _compute_symmetric_2d_sdf(sl1, spacing_col_row)
        c0_x, c0_y = _centroid_2d_mm(sl0, spacing_col_row)
        c1_x, c1_y = _centroid_2d_mm(sl1, spacing_col_row)
        dc_x = c1_x - c0_x
        dc_y = c1_y - c0_y

        span = float(k1 - k0)
        for k in range(k0 + 1, k1):
            t = (k - k0) / span
            # Shift sdf0 by +t*dc (pullback = -t*dc) and sdf1 by -(1-t)*dc (pullback = +(1-t)*dc)
            tx0 = sitk.TranslationTransform(2, (-t * dc_x, -t * dc_y))
            tx1 = sitk.TranslationTransform(2, ((1.0 - t) * dc_x, (1.0 - t) * dc_y))
            aligned0 = sitk.GetArrayFromImage(
                sitk.Resample(sdf0_img, sdf0_img, tx0, sitk.sitkLinear, 1e6, sitk.sitkFloat32)
            )
            aligned1 = sitk.GetArrayFromImage(
                sitk.Resample(sdf1_img, sdf1_img, tx1, sitk.sitkLinear, 1e6, sitk.sitkFloat32)
            )
            blended = (1.0 - t) * aligned0 + t * aligned1
            interp_plane = (blended <= 0.0).astype(np.uint8)

            if roi_mask is not None:
                roi_2d = _extract_slice_along_axis(roi_mask, axis, k)
                orig_2d = _extract_slice_along_axis(before_mask, axis, k)
                merged_2d = np.where(roi_2d, interp_plane, orig_2d).astype(np.uint8)
                _write_slice_along_axis(after_mask, axis, k, merged_2d)
            else:
                _write_slice_along_axis(after_mask, axis, k, interp_plane)
            interpolated_slice_count += 1

    if emit_progress:
        emit_progress(80, "encoding", "Encoding D05 checkpoint for interpolated segmentation.")

    staged = _stage_updated_segment(
        canonical_grid=canonical_grid,
        voxel_volume_mm3=voxel_vol,
        seg_meta=target_segment,
        before_mask=before_mask,
        after_mask=after_mask,
        other_segments=list(payload.get("otherSegments") or []),
        existing_overlap_summary=list(payload.get("existingOverlapSummary") or []),
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        skip_stage_on_no_change=bool(payload.get("skipStageOnNoChange", False)),
        staged_filename_prefix="interp",
    )

    if emit_stderr:
        emit_stderr(
            f"[spatial-worker] segmentation.interpolate axis={axis} keySlices={len(key_slices)} "
            f"interpolatedSlices={interpolated_slice_count} added={staged['addedVoxelCount']}"
        )
    if emit_progress:
        emit_progress(100, "staged", "Key-slice interpolation complete.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "axis": axis,
        "keySlices": key_slices,
        "interpolatedSliceCount": interpolated_slice_count,
        "totalVoxelCount": staged["voxelCountAfter"],
        "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
        **staged,
    }


# =============================================================================
# 4. Bounded Region Growing with Leak-Protection Fuse (segmentation.regionGrow)
# =============================================================================


def run_segmentation_region_grow_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute `segmentation.regionGrow` with physical maxRadiusMm envelope and maxGrowthVoxels leak fuse."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise P1OperatorError(exc.code, exc.message, details=exc.details) from exc

    method = payload.get("method")
    if not isinstance(method, str) or method not in VALID_REGION_GROW_METHODS:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Unsupported regionGrow method '{method}'; expected 'connected-threshold' or 'confidence-connected'.",
            details={"field": "method"},
        )

    combine_mode = payload.get("combineMode", "union")
    if not isinstance(combine_mode, str) or combine_mode not in VALID_COMBINE_MODES:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"combineMode must be 'union' or 'replace' (got '{combine_mode}').",
            details={"field": "combineMode"},
        )

    max_radius_mm = payload.get("maxRadiusMm")
    if not _is_finite_number(max_radius_mm) or float(max_radius_mm) <= 0.0 or float(max_radius_mm) > MAX_RADIUS_MM:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"maxRadiusMm is mandatory and must be a finite number in (0, {MAX_RADIUS_MM}].",
            details={"field": "maxRadiusMm"},
        )
    max_radius_mm = float(max_radius_mm)

    max_growth_voxels = payload.get("maxGrowthVoxels")
    if not _is_strict_int(max_growth_voxels) or int(max_growth_voxels) < 1:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "maxGrowthVoxels is mandatory and must be a positive integer >= 1.",
            details={"field": "maxGrowthVoxels"},
        )
    max_growth_voxels = int(max_growth_voxels)

    lower_intensity = payload.get("lowerIntensity")
    upper_intensity = payload.get("upperIntensity")
    multiplier = payload.get("multiplier", 2.5)
    iterations = payload.get("iterations", 3)
    init_radius = payload.get("initialNeighborhoodRadius", 1)

    if method == "connected-threshold":
        if not _is_finite_number(lower_intensity) or not _is_finite_number(upper_intensity):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "connected-threshold requires finite lowerIntensity and upperIntensity.",
                details={"field": "lowerIntensity"},
            )
        lower_intensity = float(lower_intensity)
        upper_intensity = float(upper_intensity)
        if lower_intensity > upper_intensity:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "lowerIntensity must be <= upperIntensity.",
                details={"field": "lowerIntensity"},
            )
    else:
        if not _is_finite_number(multiplier) or float(multiplier) <= 0.0:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "confidence-connected multiplier must be a positive finite number.",
                details={"field": "multiplier"},
            )
        if not _is_strict_int(iterations) or not (0 <= int(iterations) <= 20):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "confidence-connected iterations must be an integer in [0, 20].",
                details={"field": "iterations"},
            )
        if not _is_strict_int(init_radius) or not (0 <= int(init_radius) <= 5):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "confidence-connected initialNeighborhoodRadius must be an integer in [0, 5].",
                details={"field": "initialNeighborhoodRadius"},
            )
        multiplier = float(multiplier)
        iterations = int(iterations)
        init_radius = int(init_radius)

    raw_seeds = payload.get("seedsLPS")
    if not isinstance(raw_seeds, list) or not (1 <= len(raw_seeds) <= 16):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "seedsLPS must contain between 1 and 16 patient-LPS mm 3D coordinates.",
            details={"field": "seedsLPS"},
        )
    seeds_lps: list[list[float]] = []
    for idx, pt in enumerate(raw_seeds):
        if not isinstance(pt, (list, tuple)) or len(pt) != 3 or not all(_is_finite_number(v) for v in pt):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                f"seedsLPS[{idx}] must be a 3-element finite LPS mm vector.",
                details={"field": f"seedsLPS[{idx}]"},
            )
        seeds_lps.append([float(pt[0]), float(pt[1]), float(pt[2])])

    canonical_grid, (nx, ny, nz), _origin, spacing, _dir, v2w, voxel_vol = _validate_grid_and_sitk(
        payload.get("regularGrid"), label="regularGrid"
    )
    vol_spec = payload.get("volume")
    if not isinstance(vol_spec, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "volume specification is required.")

    # Strict grid matching between volume and target segmentation RegularGrid
    try:
        compare_regular_grids(canonical_grid, vol_spec.get("regularGrid"))
    except Exception as exc:
        raise P1OperatorError(
            getattr(exc, "code", "SPATIAL_MISMATCH"),
            getattr(exc, "message", "Volume grid does not match target segmentation RegularGrid."),
            details=getattr(exc, "details", {"reason": "GRID_MISMATCH"}),
        ) from exc

    roi_tuple = _validate_roi_ijk(payload.get("roiIjk"), nx, ny, nz)
    roi_polygon = payload.get("roiPolygon") if isinstance(payload.get("roiPolygon"), dict) else None
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_or_raise(
        payload.get("outputDir"),
        "outputDir",
        allowed_root=allowed_root,
        extra_root=allowed_output_root,
        extra_root_label="allowedOutputRoot",
        must_exist=False,
    )

    # Convert LPS seeds -> exact 0-based voxel indices and validate inside volume & authorized ROI
    w2v = invert_affine_4x4(v2w)
    roi_mask_full = _build_roi_mask((nz, ny, nx), v2w, roi_tuple, roi_polygon)
    seed_voxels: list[tuple[int, int, int]] = []
    for idx, pt in enumerate(seeds_lps):
        ijk_f = (w2v @ np.array([pt[0], pt[1], pt[2], 1.0], dtype=np.float64))[:3]
        vx, vy, vz = int(round(float(ijk_f[0]))), int(round(float(ijk_f[1]))), int(round(float(ijk_f[2])))
        if not (0 <= vx < nx and 0 <= vy < ny and 0 <= vz < nz):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                f"Seed [{idx}] maps to voxel [{vx}, {vy}, {vz}] outside volume dimensions {[nx, ny, nz]}.",
                details={"reason": "SEED_OUT_OF_VOLUME_BOUNDS", "seedIndex": idx, "voxelIjk": [vx, vy, vz]},
            )
        if roi_mask_full is not None and not bool(roi_mask_full[vz, vy, vx]):
            raise P1OperatorError(
                "PERMISSION_DENIED",
                f"Seed [{idx}] at voxel [{vx}, {vy}, {vz}] falls outside authorized ROI.",
                details={
                    "reason": "STROKE_OUT_OF_ROI",
                    "seedIndex": idx,
                    "voxelIjk": [vx, vy, vz],
                    "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
                },
            )
        seed_voxels.append((vx, vy, vz))

    # Compute tight crop enclosing all seeds +/- maxRadiusMm intersected with roiIjk
    pad_x = int(math.ceil(max_radius_mm / spacing[0])) + 2
    pad_y = int(math.ceil(max_radius_mm / spacing[1])) + 2
    pad_z = int(math.ceil(max_radius_mm / spacing[2])) + 2

    cx0 = max(0, min(s[0] for s in seed_voxels) - pad_x)
    cx1 = min(nx, max(s[0] for s in seed_voxels) + pad_x + 1)
    cy0 = max(0, min(s[1] for s in seed_voxels) - pad_y)
    cy1 = min(ny, max(s[1] for s in seed_voxels) + pad_y + 1)
    cz0 = max(0, min(s[2] for s in seed_voxels) - pad_z)
    cz1 = min(nz, max(s[2] for s in seed_voxels) + pad_z + 1)

    if roi_tuple is not None:
        cx0, cx1 = max(cx0, roi_tuple[0]), min(cx1, roi_tuple[1])
        cy0, cy1 = max(cy0, roi_tuple[2]), min(cy1, roi_tuple[3])
        cz0, cz1 = max(cz0, roi_tuple[4]), min(cz1, roi_tuple[5])

    crop_voxels = (cx1 - cx0) * (cy1 - cy0) * (cz1 - cz0)
    _check_p1_memory_budget(
        crop_voxels * 24 + nx * ny * nz * 2,
        payload.get("limits"),
        context_label=f"segmentation.regionGrow ({method} crop {cx1 - cx0}x{cy1 - cy0}x{cz1 - cz0})",
        extra_details={"method": method, "maxRadiusMm": max_radius_mm},
    )

    if emit_progress:
        emit_progress(20, "reading", "Loading calibrated volume subvolume for bounded region growing.")

    vol_crop, _, _, _, _, _, _ = _load_calibrated_volume_float32(
        vol_spec,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        crop_ijk=(cx0, cx1, cy0, cy1, cz0, cz1),
        label="volume",
    )
    if is_cancelled and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise P1OperatorError("CANCELLED", "segmentation.regionGrow cancelled before compute.")

    # Build exact physical Euclidean distance envelope from seeds in LPS mm
    lz, ly, lx = vol_crop.shape
    gz, gy, gx = np.meshgrid(
        np.arange(cz0, cz1, dtype=np.float64),
        np.arange(cy0, cy1, dtype=np.float64),
        np.arange(cx0, cx1, dtype=np.float64),
        indexing="ij",
    )
    wx = v2w[0, 0] * gx + v2w[0, 1] * gy + v2w[0, 2] * gz + v2w[0, 3]
    wy = v2w[1, 0] * gx + v2w[1, 1] * gy + v2w[1, 2] * gz + v2w[1, 3]
    wz = v2w[2, 0] * gx + v2w[2, 1] * gy + v2w[2, 2] * gz + v2w[2, 3]

    min_dist_sq = np.full((lz, ly, lx), np.inf, dtype=np.float64)
    for sx_lps, sy_lps, sz_lps in seeds_lps:
        d2 = (wx - sx_lps) ** 2 + (wy - sy_lps) ** 2 + (wz - sz_lps) ** 2
        np.minimum(min_dist_sq, d2, out=min_dist_sq)
    allowed_crop = min_dist_sq <= (max_radius_mm + 1e-6) ** 2

    if roi_mask_full is not None:
        allowed_crop &= roi_mask_full[cz0:cz1, cy0:cy1, cx0:cx1]

    local_seeds = [(vx - cx0, vy - cy0, vz - cz0) for (vx, vy, vz) in seed_voxels]
    for idx, (lsx, lsy, lsz) in enumerate(local_seeds):
        if not (0 <= lsx < lx and 0 <= lsy < ly and 0 <= lsz < lz) or not bool(allowed_crop[lsz, lsy, lsx]):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                f"Seed [{idx}] maps to voxel {list(seed_voxels[idx])} whose center lies outside the maxRadiusMm ({max_radius_mm} mm) or ROI envelope.",
                details={
                    "reason": "SEED_OUTSIDE_MAX_RADIUS_ENVELOPE",
                    "seedIndex": idx,
                    "voxelIjk": list(seed_voxels[idx]),
                    "maxRadiusMm": max_radius_mm,
                },
            )

    if emit_progress:
        emit_progress(50, "growing", f"Executing bounded '{method}' region growing.")

    import SimpleITK as sitk

    if method == "connected-threshold":
        assert lower_intensity is not None and upper_intensity is not None
        sentinel = float(lower_intensity - max(1000.0, abs(upper_intensity - lower_intensity) + 1000.0))
        masked_crop = np.where(allowed_crop, vol_crop, sentinel).astype(np.float32)
        crop_img = sitk.GetImageFromArray(masked_crop)
        crop_img.SetSpacing(spacing)
        grown_img = sitk.ConnectedThreshold(
            crop_img,
            seedList=local_seeds,
            lower=lower_intensity,
            upper=upper_intensity,
            replaceValue=1,
        )
        grown_crop = (sitk.GetArrayFromImage(grown_img) > 0).astype(np.uint8)
    else:
        # Masked confidence-connected: compute initial & iterative mean/sample-std STRICTLY over
        # in-envelope (`allowed_crop`) voxels so sentinel values NEVER poison neighborhood statistics.
        region = np.zeros((lz, ly, lx), dtype=bool)
        for lsx, lsy, lsz in local_seeds:
            z_lo, z_hi = max(0, lsz - init_radius), min(lz, lsz + init_radius + 1)
            y_lo, y_hi = max(0, lsy - init_radius), min(ly, lsy + init_radius + 1)
            x_lo, x_hi = max(0, lsx - init_radius), min(lx, lsx + init_radius + 1)
            region[z_lo:z_hi, y_lo:y_hi, x_lo:x_hi] = True
        region &= allowed_crop

        for _ in range(iterations + 1):
            vals = vol_crop[region].astype(np.float64, copy=False)
            if vals.size == 0:
                region.fill(False)
                break
            mean_val = float(np.mean(vals))
            var_val = float(np.var(vals, ddof=1)) if vals.size > 1 else 0.0
            std_val = math.sqrt(max(0.0, var_val))
            lo = mean_val - multiplier * std_val
            hi = mean_val + multiplier * std_val
            sentinel = float(lo - max(1000.0, abs(hi - lo) + 1000.0))
            masked_crop = np.where(allowed_crop, vol_crop, sentinel).astype(np.float32)
            crop_img = sitk.GetImageFromArray(masked_crop)
            crop_img.SetSpacing(spacing)
            grown_img = sitk.ConnectedThreshold(
                crop_img,
                seedList=local_seeds,
                lower=lo,
                upper=hi,
                replaceValue=1,
            )
            next_region = (sitk.GetArrayFromImage(grown_img) > 0) & allowed_crop
            if np.array_equal(next_region, region):
                break
            region = next_region
            if not np.any(region):
                break

        grown_crop = region.astype(np.uint8)

    grown_voxels = int(np.count_nonzero(grown_crop))
    # Mandatory Leak-Protection Fuse: fail closed BEFORE staging anything!
    if grown_voxels > max_growth_voxels:
        raise P1OperatorError(
            "LIMIT_EXCEEDED",
            f"Region growing leaked to {grown_voxels} voxels, exceeding maxGrowthVoxels fuse ({max_growth_voxels}).",
            details={
                "reason": "LEAK_GUARD_TRIGGERED",
                "grownVoxelCount": grown_voxels,
                "maxGrowthVoxels": max_growth_voxels,
                "maxRadiusMm": max_radius_mm,
                "method": method,
            },
            suggestions=[
                "Tighten intensity bounds/multiplier, reduce maxRadiusMm, or increase maxGrowthVoxels if the structure is legitimately larger."
            ],
        )

    target_segment = payload.get("targetSegment")
    if not isinstance(target_segment, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "targetSegment must be an object.")

    before_mask = _decode_segment_mask(
        target_segment, allowed_root=allowed_root, allowed_input_root=allowed_input_root
    )
    if combine_mode == "replace":
        if roi_mask_full is not None:
            after_mask = before_mask.copy()
            after_mask[roi_mask_full] = 0
        else:
            after_mask = np.zeros_like(before_mask)
        after_mask[cz0:cz1, cy0:cy1, cx0:cx1] = np.where(
            grown_crop > 0, 1, after_mask[cz0:cz1, cy0:cy1, cx0:cx1]
        ).astype(np.uint8)
    else:
        after_mask = before_mask.copy()
        after_mask[cz0:cz1, cy0:cy1, cx0:cx1] = np.bitwise_or(
            after_mask[cz0:cz1, cy0:cy1, cx0:cx1], grown_crop
        )

    if emit_progress:
        emit_progress(80, "encoding", "Encoding D05 checkpoint for region growing result.")

    staged = _stage_updated_segment(
        canonical_grid=canonical_grid,
        voxel_volume_mm3=voxel_vol,
        seg_meta=target_segment,
        before_mask=before_mask,
        after_mask=after_mask,
        other_segments=list(payload.get("otherSegments") or []),
        existing_overlap_summary=list(payload.get("existingOverlapSummary") or []),
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        skip_stage_on_no_change=bool(payload.get("skipStageOnNoChange", False)),
        staged_filename_prefix="rgrow",
    )

    if emit_stderr:
        emit_stderr(
            f"[spatial-worker] segmentation.regionGrow method={method} grown={grown_voxels} "
            f"maxRadiusMm={max_radius_mm} maxGrowthVoxels={max_growth_voxels}"
        )
    if emit_progress:
        emit_progress(100, "staged", "Region growing complete.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "method": method,
        "combineMode": combine_mode,
        "seedVoxelsIjk": [list(s) for s in seed_voxels],
        "grownVoxelCount": grown_voxels,
        "grownVolumeMl": _round6((grown_voxels * voxel_vol) / 1000.0),
        "maxRadiusMm": max_radius_mm,
        "maxGrowthVoxels": max_growth_voxels,
        "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
        **staged,
    }


# =============================================================================
# 5. Rigid & Affine Registration (spatial.register)
# =============================================================================


def _sitk_linear_transform_to_mat4(tx: Any) -> np.ndarray:
    """Extract exact 4x4 homogeneous matrix (fixed LPS -> moving LPS) from any linear/composite ITK transform."""
    p0 = np.array(tx.TransformPoint((0.0, 0.0, 0.0)), dtype=np.float64)
    c0 = np.array(tx.TransformPoint((1.0, 0.0, 0.0)), dtype=np.float64) - p0
    c1 = np.array(tx.TransformPoint((0.0, 1.0, 0.0)), dtype=np.float64) - p0
    c2 = np.array(tx.TransformPoint((0.0, 0.0, 1.0)), dtype=np.float64) - p0
    mat = np.eye(4, dtype=np.float64)
    mat[:3, 0] = c0
    mat[:3, 1] = c1
    mat[:3, 2] = c2
    mat[:3, 3] = p0
    return mat


def run_spatial_register_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute deterministic multi-resolution 3D Rigid or Affine registration via Mattes MI."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise P1OperatorError(exc.code, exc.message, details=exc.details) from exc

    transform_type = payload.get("transformType", "rigid")
    if not isinstance(transform_type, str) or transform_type not in VALID_REGISTER_TYPES:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"transformType must be 'rigid' or 'affine' (got '{transform_type}').",
            details={"field": "transformType"},
        )

    histogram_bins = payload.get("histogramBins", 80)
    if not _is_strict_int(histogram_bins) or not (16 <= int(histogram_bins) <= 256):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "histogramBins must be an integer in [16, 256].",
            details={"field": "histogramBins"},
        )
    histogram_bins = int(histogram_bins)

    max_iterations = payload.get("maxIterations", 400)
    if not _is_strict_int(max_iterations) or not (10 <= int(max_iterations) <= 2000):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "maxIterations must be an integer in [10, 2000].",
            details={"field": "maxIterations"},
        )
    max_iterations = int(max_iterations)

    sampling_seed = payload.get("samplingSeed", 42)
    if not _is_strict_int(sampling_seed) or int(sampling_seed) < 0:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "samplingSeed must be a non-negative integer.",
            details={"field": "samplingSeed"},
        )
    sampling_seed = int(sampling_seed)

    raw_sampling_pct = payload.get("samplingPercentage")
    if raw_sampling_pct is not None and (
        not _is_finite_number(raw_sampling_pct)
        or float(raw_sampling_pct) <= 0.0
        or float(raw_sampling_pct) > 1.0
    ):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "samplingPercentage must be in (0, 1] when provided.",
            details={"field": "samplingPercentage"},
        )

    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")

    fixed_spec = payload.get("fixedVolume")
    moving_spec = payload.get("movingVolume")
    if not isinstance(fixed_spec, dict) or not isinstance(moving_spec, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "fixedVolume and movingVolume must be objects.")

    _, f_pre_dims, _, _, _, _, _ = _validate_grid_and_sitk(
        fixed_spec.get("regularGrid"), label="fixedVolume.regularGrid"
    )
    _, m_pre_dims, _, _, _, _, _ = _validate_grid_and_sitk(
        moving_spec.get("regularGrid"), label="movingVolume.regularGrid"
    )
    est_reg_bytes = (
        f_pre_dims[0] * f_pre_dims[1] * f_pre_dims[2]
        + m_pre_dims[0] * m_pre_dims[1] * m_pre_dims[2]
    ) * 12
    _check_p1_memory_budget(
        est_reg_bytes,
        payload.get("limits"),
        context_label=f"spatial.register ({transform_type} {f_pre_dims} + {m_pre_dims})",
        extra_details={
            "transformType": transform_type,
            "fixedDimsXYZ": list(f_pre_dims),
            "movingDimsXYZ": list(m_pre_dims),
        },
    )

    if emit_progress:
        emit_progress(15, "reading", "Loading fixed and moving calibrated volumes.")

    fixed_arr, fixed_grid, f_dims, f_orig, f_sp, f_dir, f_mat = _load_calibrated_volume_float32(
        fixed_spec,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        label="fixedVolume",
    )
    moving_arr, moving_grid, m_dims, m_orig, m_sp, m_dir, _m_mat = _load_calibrated_volume_float32(
        moving_spec,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        label="movingVolume",
    )

    if is_cancelled and is_cancelled():
        raise P1OperatorError("CANCELLED", "spatial.register cancelled before optimization.")

    import SimpleITK as sitk

    fixed_img = sitk.GetImageFromArray(fixed_arr)
    fixed_img.SetOrigin(f_orig)
    fixed_img.SetSpacing(f_sp)
    fixed_img.SetDirection(f_dir)

    moving_img = sitk.GetImageFromArray(moving_arr)
    moving_img.SetOrigin(m_orig)
    moving_img.SetSpacing(m_sp)
    moving_img.SetDirection(m_dir)

    base_tx: Any = (
        sitk.Euler3DTransform() if transform_type == "rigid" else sitk.AffineTransform(3)
    )
    init_tx = sitk.CenteredTransformInitializer(
        fixed_img,
        moving_img,
        base_tx,
        sitk.CenteredTransformInitializerFilter.GEOMETRY,
    )

    fixed_voxel_count = int(f_dims[0] * f_dims[1] * f_dims[2])
    min_dim = min(f_dims[0], f_dims[1], f_dims[2], m_dims[0], m_dims[1], m_dims[2])
    if min_dim >= 32:
        shrink_factors = [4, 2, 1] if min_dim >= 64 else [2, 1]
        smoothing_sigmas = [2.0, 1.0, 0.0] if min_dim >= 64 else [1.0, 0.0]
    elif min_dim >= 12:
        shrink_factors = [2, 1]
        smoothing_sigmas = [1.0, 0.0]
    else:
        shrink_factors = [1]
        smoothing_sigmas = [0.0]

    def _configure_metric(reg_obj: Any) -> None:
        reg_obj.SetMetricAsMattesMutualInformation(numberOfHistogramBins=histogram_bins)
        if raw_sampling_pct is not None and float(raw_sampling_pct) < 1.0:
            reg_obj.SetMetricSamplingStrategy(reg_obj.REGULAR)
            reg_obj.SetMetricSamplingPercentage(float(raw_sampling_pct), sampling_seed)
        elif fixed_voxel_count > 250_000:
            pct = min(1.0, max(0.05, 200_000.0 / float(fixed_voxel_count)))
            reg_obj.SetMetricSamplingStrategy(reg_obj.REGULAR)
            reg_obj.SetMetricSamplingPercentage(pct, sampling_seed)
        else:
            reg_obj.SetMetricSamplingStrategy(reg_obj.NONE)
        reg_obj.SetInterpolator(sitk.sitkLinear)

    if emit_progress:
        emit_progress(35, "optimizing", f"Running multi-resolution {transform_type} Mattes MI registration.")

    # Evaluate initial metric before optimization
    eval_reg = sitk.ImageRegistrationMethod()
    _configure_metric(eval_reg)
    eval_reg.SetInitialTransform(init_tx, inPlace=False)
    try:
        initial_metric = float(eval_reg.MetricEvaluate(fixed_img, moving_img))
    except Exception as exc:
        raise P1OperatorError(
            "WORKER_FAILED",
            f"Registration failed to evaluate initial metric: {sanitize_public_text(str(exc), 'insufficient overlap')}.",
            details={"reason": "REGISTRATION_INIT_FAILED"},
        ) from exc

    reg = sitk.ImageRegistrationMethod()
    _configure_metric(reg)
    reg.SetOptimizerAsRegularStepGradientDescent(
        learningRate=2.0,
        minStep=1e-7,
        numberOfIterations=max_iterations,
        relaxationFactor=0.6,
        gradientMagnitudeTolerance=1e-8,
    )
    reg.SetOptimizerScalesFromPhysicalShift()
    reg.SetShrinkFactorsPerLevel(shrink_factors)
    reg.SetSmoothingSigmasPerLevel(smoothing_sigmas)
    reg.SmoothingSigmasAreSpecifiedInPhysicalUnitsOn()
    reg.SetInitialTransform(init_tx, inPlace=False)

    try:
        final_tx = reg.Execute(fixed_img, moving_img)
    except Exception as exc:
        raise P1OperatorError(
            "WORKER_FAILED",
            f"SimpleITK {transform_type} registration failed: {sanitize_public_text(str(exc), 'optimization error')}.",
            details={"reason": "REGISTRATION_OPTIMIZATION_FAILED", "transformType": transform_type},
        ) from exc

    final_metric = float(reg.GetMetricValue())
    iterations_completed = int(reg.GetOptimizerIteration())
    stop_condition = sanitize_public_text(
        str(reg.GetOptimizerStopConditionDescription() or "completed").strip(),
        "completed",
    )

    # ITK registration transform maps fixed physical LPS -> moving physical LPS.
    fixed_to_moving = _sitk_linear_transform_to_mat4(final_tx)
    det = float(np.linalg.det(fixed_to_moving[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise P1OperatorError(
            "WORKER_FAILED",
            "Registered transform is singular (non-invertible).",
            details={"reason": "SINGULAR_REGISTERED_TRANSFORM", "determinant3x3": det},
        )
    moving_to_fixed = invert_affine_4x4(fixed_to_moving)

    matrix_inv_err = float(np.max(np.abs(fixed_to_moving @ moving_to_fixed - np.eye(4))))
    if matrix_inv_err > INVERSE_MATRIX_TOLERANCE:
        raise P1OperatorError(
            "WORKER_FAILED",
            f"Registration matrix inverse error {matrix_inv_err:.3e} exceeded tolerance {INVERSE_MATRIX_TOLERANCE:.1e}.",
            details={"reason": "INVERSE_TOLERANCE_EXCEEDED", "matrixInverseError": matrix_inv_err},
        )

    # Measure physical round-trip error across the 8 fixed volume corners (mm)
    max_rt_err_mm = 0.0
    for cx in (0, f_dims[0] - 1):
        for cy in (0, f_dims[1] - 1):
            for cz in (0, f_dims[2] - 1):
                p_fixed = (f_mat @ np.array([float(cx), float(cy), float(cz), 1.0], dtype=np.float64))[:3]
                p_mov = (fixed_to_moving @ np.array([p_fixed[0], p_fixed[1], p_fixed[2], 1.0]))[:3]
                p_back = (moving_to_fixed @ np.array([p_mov[0], p_mov[1], p_mov[2], 1.0]))[:3]
                err = float(np.linalg.norm(p_back - p_fixed))
                if err > max_rt_err_mm:
                    max_rt_err_mm = err

    if max_rt_err_mm > INVERSE_MATRIX_TOLERANCE:
        raise P1OperatorError(
            "WORKER_FAILED",
            f"Registration round-trip error {max_rt_err_mm:.3e} mm exceeded tolerance {INVERSE_MATRIX_TOLERANCE:.1e} mm.",
            details={"reason": "INVERSE_TOLERANCE_EXCEEDED", "inverseRoundTripMaxErrorMm": max_rt_err_mm},
        )

    if emit_stderr:
        emit_stderr(
            f"[spatial-worker] spatial.register type={transform_type} iters={iterations_completed} "
            f"initMI={initial_metric:.6f} finalMI={final_metric:.6f} invErrMm={max_rt_err_mm:.3e}"
        )
    if emit_progress:
        emit_progress(100, "completed", "Registration transform verified.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "fixedFrameId": str(fixed_grid["spatial"]["frameId"]),
        "movingFrameId": str(moving_grid["spatial"]["frameId"]),
        "transformType": transform_type,
        "metric": "mattes-mutual-information",
        "fixedToMovingLPS": _mat4_to_list(fixed_to_moving),
        "movingToFixedLPS": _mat4_to_list(moving_to_fixed),
        "initialMetricValue": _norm_zero(initial_metric),
        "finalMetricValue": _norm_zero(final_metric),
        "optimizerStopCondition": stop_condition,
        "iterations": iterations_completed,
        "inverseRoundTripMaxErrorMm": _norm_zero(max_rt_err_mm),
        "matrixInverseMaxError": _norm_zero(matrix_inv_err),
        "pyramidShrinkFactors": shrink_factors,
        "pyramidSmoothingSigmasMm": smoothing_sigmas,
        "histogramBins": histogram_bins,
        "computedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }


# =============================================================================
# 6. Vascular Territory Partitioning & Ridge Centerline (vascular.territory)
# =============================================================================


def _compute_ridge_centerline(
    vessel_mask_crop: np.ndarray,
    crop_origin_ijk: tuple[int, int, int],
    spacing: tuple[float, float, float],
    v2w: np.ndarray,
    endpoints_lps: list[list[float]],
) -> dict[str, Any]:
    """Extract medial-ridge centerline between two LPS endpoints via SDF + 26-neighbor Dijkstra."""
    if not np.any(vessel_mask_crop):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "Centerline vessel mask is empty.",
            details={"reason": "EMPTY_CENTERLINE_VESSEL"},
        )
    ox, oy, oz = crop_origin_ijk
    lz, ly, lx = vessel_mask_crop.shape
    w2v = invert_affine_4x4(v2w)
    max_sp = max(spacing)

    # Resolve & snap endpoints into local vessel crop
    fg_coords = np.argwhere(vessel_mask_crop > 0)  # (N, 3) in [z, y, x]
    fg_world = (
        (fg_coords[:, 2] + ox)[:, None] * v2w[:3, 0][None, :]
        + (fg_coords[:, 1] + oy)[:, None] * v2w[:3, 1][None, :]
        + (fg_coords[:, 0] + oz)[:, None] * v2w[:3, 2][None, :]
        + v2w[:3, 3][None, :]
    )

    resolved_local: list[tuple[int, int, int]] = []
    for idx, pt in enumerate(endpoints_lps):
        ijk_f = (w2v @ np.array([pt[0], pt[1], pt[2], 1.0], dtype=np.float64))[:3]
        gx, gy, gz = int(round(float(ijk_f[0]))), int(round(float(ijk_f[1]))), int(round(float(ijk_f[2])))
        lx_i, ly_i, lz_i = gx - ox, gy - oy, gz - oz
        if 0 <= lx_i < lx and 0 <= ly_i < ly and 0 <= lz_i < lz and vessel_mask_crop[lz_i, ly_i, lx_i] > 0:
            resolved_local.append((lz_i, ly_i, lx_i))
        else:
            dists = np.linalg.norm(fg_world - np.array(pt, dtype=np.float64)[None, :], axis=1)
            best_i = int(np.argmin(dists))
            best_dist = float(dists[best_i])
            if best_dist > max_sp * 1.5 + 1e-6:
                raise P1OperatorError(
                    "INVALID_ARGUMENT",
                    f"Centerline endpoint [{idx}] lies {best_dist:.3f} mm outside the vessel mask (max snap {max_sp * 1.5:.3f} mm).",
                    details={"reason": "ENDPOINT_OUTSIDE_VESSEL", "endpointIndex": idx, "distanceMm": _round6(best_dist)},
                )
            nz_i, ny_i, nx_i = int(fg_coords[best_i, 0]), int(fg_coords[best_i, 1]), int(fg_coords[best_i, 2])
            resolved_local.append((nz_i, ny_i, nx_i))

    start_zyx, end_zyx = resolved_local[0], resolved_local[1]
    if start_zyx == end_zyx:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "Centerline start and end points map to the same vessel voxel; provide two distinct endpoints.",
            details={
                "reason": "COINCIDENT_CENTERLINE_ENDPOINTS",
                "voxelIjk": [start_zyx[2] + ox, start_zyx[1] + oy, start_zyx[0] + oz],
            },
        )

    import SimpleITK as sitk

    # Compute physical medial distance field (distance to nearest vessel wall) using SignedMaurerDistanceMap
    padded = np.pad((vessel_mask_crop > 0).astype(np.uint8, copy=False), 1, mode="constant", constant_values=0)
    inv_img = sitk.GetImageFromArray((1 - padded).astype(np.uint8, copy=False))
    inv_img.SetSpacing(spacing)
    wall_dist_padded = sitk.GetArrayFromImage(
        sitk.SignedMaurerDistanceMap(
            inv_img, insideIsPositive=False, squaredDistance=False, useImageSpacing=True
        )
    )
    radius_map = np.maximum(wall_dist_padded[1:-1, 1:-1, 1:-1].astype(np.float64), 1e-3)
    r_max = float(np.max(radius_map[vessel_mask_crop > 0]))
    penalty_map = (r_max / radius_map) ** 2

    # Precompute 26-neighbor offsets and exact physical step lengths in mm
    neighbors: list[tuple[int, int, int, float]] = []
    for dz in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dz == 0 and dy == 0 and dx == 0:
                    continue
                step_vec = dx * v2w[:3, 0] + dy * v2w[:3, 1] + dz * v2w[:3, 2]
                neighbors.append((dz, dy, dx, float(np.linalg.norm(step_vec))))

    # Dijkstra minimum-cost ridge path inside vessel mask
    dist_cost = np.full((lz, ly, lx), np.inf, dtype=np.float64)
    prev_map: dict[tuple[int, int, int], tuple[int, int, int]] = {}
    dist_cost[start_zyx] = 0.0
    heap: list[tuple[float, int, int, int]] = [(0.0, start_zyx[0], start_zyx[1], start_zyx[2])]

    found = False
    while heap:
        cur_cost, cz, cy, cx = heapq.heappop(heap)
        if cur_cost > dist_cost[cz, cy, cx]:
            continue
        if (cz, cy, cx) == end_zyx:
            found = True
            break
        p_u = float(penalty_map[cz, cy, cx])
        for dz, dy, dx, step_mm in neighbors:
            nz_i, ny_i, nx_i = cz + dz, cy + dy, cx + dx
            if 0 <= nz_i < lz and 0 <= ny_i < ly and 0 <= nx_i < lx and vessel_mask_crop[nz_i, ny_i, nx_i] > 0:
                edge_cost = step_mm * 0.5 * (p_u + float(penalty_map[nz_i, ny_i, nx_i]))
                cand = cur_cost + edge_cost
                if cand < dist_cost[nz_i, ny_i, nx_i]:
                    dist_cost[nz_i, ny_i, nx_i] = cand
                    prev_map[(nz_i, ny_i, nx_i)] = (cz, cy, cx)
                    heapq.heappush(heap, (cand, nz_i, ny_i, nx_i))

    if not found:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "Centerline endpoints are not connected within the vessel mask.",
            details={"reason": "CENTERLINE_DISCONNECTED_ENDPOINTS"},
        )

    path_local: list[tuple[int, int, int]] = []
    cur = end_zyx
    while True:
        path_local.append(cur)
        if cur == start_zyx:
            break
        cur = prev_map[cur]
    path_local.reverse()

    polyline_lps: list[list[float]] = []
    radii_mm: list[float] = []
    for pz_i, py_i, px_i in path_local:
        gx, gy, gz = float(px_i + ox), float(py_i + oy), float(pz_i + oz)
        pt = (v2w @ np.array([gx, gy, gz, 1.0], dtype=np.float64))[:3]
        polyline_lps.append([_round6(pt[0]), _round6(pt[1]), _round6(pt[2])])
        radii_mm.append(float(radius_map[pz_i, py_i, px_i]))

    arc_length_mm = 0.0
    for i in range(len(polyline_lps) - 1):
        a = polyline_lps[i]
        b = polyline_lps[i + 1]
        arc_length_mm += math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2)

    return {
        "pointCount": len(polyline_lps),
        "polylineLPS": polyline_lps,
        "arcLengthMm": _round6(arc_length_mm),
        "meanRadiusMm": _round6(float(np.mean(radii_mm))),
        "minRadiusMm": _round6(float(np.min(radii_mm))),
        "maxRadiusMm": _round6(float(np.max(radii_mm))),
        "startVoxelIjk": [start_zyx[2] + ox, start_zyx[1] + oy, start_zyx[0] + oz],
        "endVoxelIjk": [end_zyx[2] + ox, end_zyx[1] + oy, end_zyx[0] + oz],
    }


def run_vascular_territory_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute physical-mm masked Voronoi vascular territory partitioning + optional ridge centerline."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise P1OperatorError(exc.code, exc.message, details=exc.details) from exc

    canonical_grid, (nx, ny, nz), _origin, spacing, _dir, v2w, voxel_vol = _validate_grid_and_sitk(
        payload.get("regularGrid")
    )
    organ_seg = payload.get("organSegment")
    vessel_segs = payload.get("vesselSegments")
    if not isinstance(organ_seg, dict):
        raise P1OperatorError("INVALID_ARGUMENT", "organSegment must be an object.")
    if not isinstance(vessel_segs, list) or not (2 <= len(vessel_segs) <= 16):
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "vesselSegments must contain between 2 and 16 distinct vessel branch segments.",
            details={"field": "vesselSegments"},
        )

    compute_centerline = bool(payload.get("computeCenterline", False))
    raw_endpoints = payload.get("centerlineEndpointsLPS")
    centerline_seg_id = payload.get("centerlineSegmentId")
    centerline_matched_idx: int | None = None
    if isinstance(centerline_seg_id, str) and centerline_seg_id.strip():
        trimmed_cl_id = centerline_seg_id.strip()
        centerline_matched_idx = next(
            (i for i, vs in enumerate(vessel_segs) if str(vs.get("segmentId", "")) == trimmed_cl_id),
            None,
        )
        if centerline_matched_idx is None:
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                f"centerlineSegmentId '{trimmed_cl_id}' must be one of the supplied vesselSegments.",
                details={
                    "reason": "INVALID_CENTERLINE_SEGMENT",
                    "field": "centerlineSegmentId",
                    "centerlineSegmentId": trimmed_cl_id,
                },
            )
    endpoints_lps: list[list[float]] | None = None
    if compute_centerline:
        if (
            not isinstance(raw_endpoints, list)
            or len(raw_endpoints) != 2
            or not all(
                isinstance(pt, (list, tuple)) and len(pt) == 3 and all(_is_finite_number(v) for v in pt)
                for pt in raw_endpoints
            )
        ):
            raise P1OperatorError(
                "INVALID_ARGUMENT",
                "centerlineEndpointsLPS must be a pair of 3-element finite LPS mm coordinates when computeCenterline is true.",
                details={"field": "centerlineEndpointsLPS"},
            )
        endpoints_lps = [[float(v) for v in raw_endpoints[0]], [float(v) for v in raw_endpoints[1]]]

    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")
    output_dir = _resolve_path_or_raise(
        payload.get("outputDir"),
        "outputDir",
        allowed_root=allowed_root,
        extra_root=allowed_output_root,
        extra_root_label="allowedOutputRoot",
        must_exist=False,
    )

    if emit_progress:
        emit_progress(15, "decoding", "Decoding organ and vessel masks for territory partitioning.")

    organ_mask = _decode_segment_mask(
        organ_seg, allowed_root=allowed_root, allowed_input_root=allowed_input_root
    )
    organ_voxels = int(np.count_nonzero(organ_mask))
    if organ_voxels == 0:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            f"Organ segment '{organ_seg.get('segmentId')}' is empty; cannot partition territories.",
            details={"reason": "EMPTY_ORGAN_SEGMENT"},
        )

    vessel_masks: list[np.ndarray] = []
    non_empty_vessels = 0
    for vs in vessel_segs:
        vm = _decode_segment_mask(vs, allowed_root=allowed_root, allowed_input_root=allowed_input_root)
        vessel_masks.append(vm)
        if np.any(vm):
            non_empty_vessels += 1
    if non_empty_vessels == 0:
        raise P1OperatorError(
            "INVALID_ARGUMENT",
            "All supplied vessel branch segments are empty; cannot compute vascular territories.",
            details={"reason": "EMPTY_VESSEL_SEGMENTS"},
        )

    # Tight bounding box enclosing organ and all vessels for fast, memory-efficient Danielsson distance maps
    union_all = (organ_mask > 0).copy()
    for vm in vessel_masks:
        union_all |= vm > 0
    uz, uy, ux = np.nonzero(union_all)
    bx0, bx1 = int(ux.min()), int(ux.max()) + 1
    by0, by1 = int(uy.min()), int(uy.max()) + 1
    bz0, bz1 = int(uz.min()), int(uz.max()) + 1

    organ_crop = organ_mask[bz0:bz1, by0:by1, bx0:bx1] > 0
    crop_voxels = (bx1 - bx0) * (by1 - by0) * (bz1 - bz0)
    _check_p1_memory_budget(
        crop_voxels * (4 * (len(vessel_segs) + 2) + 8) + nx * ny * nz * 2,
        payload.get("limits"),
        context_label=f"vascular.territory ({len(vessel_segs)} branches on {bx1 - bx0}x{by1 - by0}x{bz1 - bz0})",
        extra_details={"vesselBranchCount": len(vessel_segs)},
    )

    # Validate & compute optional centerline BEFORE staging any territory files so errors fail cleanly with zero staged artifacts.
    centerline_out: dict[str, Any] | None = None
    if compute_centerline and endpoints_lps is not None:
        if emit_progress:
            emit_progress(30, "centerline", "Extracting medial-ridge vascular centerline.")
        if centerline_matched_idx is not None:
            cl_mask_crop = vessel_masks[centerline_matched_idx][bz0:bz1, by0:by1, bx0:bx1]
        else:
            cl_mask_crop = np.zeros(organ_crop.shape, dtype=np.uint8)
            for vm in vessel_masks:
                cl_mask_crop |= (vm[bz0:bz1, by0:by1, bx0:bx1] > 0).astype(np.uint8)
        centerline_out = _compute_ridge_centerline(
            vessel_mask_crop=cl_mask_crop,
            crop_origin_ijk=(bx0, by0, bz0),
            spacing=spacing,
            v2w=v2w,
            endpoints_lps=endpoints_lps,
        )

    if emit_progress:
        emit_progress(45, "computing", f"Computing physical-mm Danielsson distance maps for {len(vessel_segs)} vessel branches.")

    import SimpleITK as sitk

    dist_maps: list[np.ndarray] = []
    for idx, vm in enumerate(vessel_masks):
        if is_cancelled and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise P1OperatorError("CANCELLED", "vascular.territory cancelled during distance calculation.")
        v_crop = vm[bz0:bz1, by0:by1, bx0:bx1]
        if np.any(v_crop):
            img = sitk.GetImageFromArray((v_crop > 0).astype(np.uint8, copy=False))
            img.SetSpacing(spacing)
            dm = sitk.DanielssonDistanceMap(
                img, inputIsBinary=True, squaredDistance=False, useImageSpacing=True
            )
            dist_maps.append(sitk.GetArrayFromImage(dm).astype(np.float32, copy=False))
        else:
            dist_maps.append(np.full(organ_crop.shape, np.inf, dtype=np.float32))

    # Deterministic Voronoi assignment: np.argmin breaks ties by lowest ordered vesselSegmentIds index
    dist_stack = np.stack(dist_maps, axis=0)
    owner_idx = np.argmin(dist_stack, axis=0)

    if emit_progress:
        emit_progress(75, "encoding", "Encoding territory D05 checkpoints and verifying conservation.")

    output_dir.mkdir(parents=True, exist_ok=True)
    territories_out: list[dict[str, Any]] = []
    digest_records: list[dict[str, Any]] = []
    territory_voxel_sum = 0

    for idx, vs in enumerate(vessel_segs):
        if is_cancelled and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise P1OperatorError("CANCELLED", "vascular.territory cancelled during encoding.")
        v_seg_id = str(vs["segmentId"])
        v_label = str(vs["label"])
        t_num = idx + 1
        t_seg_id = _cap_safe_id(f"territory-{t_num}-", v_seg_id, 256)
        t_label = f"Territory ({v_label})"

        t_crop = organ_crop & (owner_idx == idx)
        t_full = np.zeros((nz, ny, nx), dtype=np.uint8)
        t_full[bz0:bz1, by0:by1, bx0:bx1] = t_crop.astype(np.uint8)

        t_voxels = int(np.count_nonzero(t_crop))
        territory_voxel_sum += t_voxels
        t_mm3 = t_voxels * voxel_vol
        t_ml = t_mm3 / 1000.0
        frac = float(t_voxels) / float(organ_voxels)

        if t_voxels > 0:
            t_dists = dist_maps[idx][t_crop]
            mean_d = _round6(float(np.mean(t_dists)))
            max_d = _round6(float(np.max(t_dists)))
        else:
            mean_d = None
            max_d = None

        slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(t_full)
        obj_digest = compute_object_digest_sha256(
            regular_grid=canonical_grid,
            segment_id=t_seg_id,
            segment_number=t_num,
            label=t_label,
            category=None,
            prop_type=None,
            slice_digests=slice_digests,
        )
        ckpt_manifest, ckpt_payload = encode_mask_checkpoint(
            t_full,
            reference_grid=canonical_grid,
            segment_number=t_num,
            segment_label=t_label,
            codec=DEFAULT_MASK_CODEC,
            compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
            chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
        )
        staged_name: str | None = None
        ckpt_sha: str | None = None
        ckpt_bytes = 0
        if not ckpt_manifest["empty"]:
            staged_name = f"territory_ckpt_{t_num}.d05.bin"
            ckpt_sha = _atomic_write_bytes(output_dir / staged_name, ckpt_payload)
            ckpt_bytes = len(ckpt_payload)

        non_empty_slices = [int(z) for z in np.flatnonzero(np.any(t_full, axis=(1, 2))).tolist()]
        staged_seg = {
            "segmentId": t_seg_id,
            "segmentNumber": t_num,
            "label": t_label,
            "voxelCount": t_voxels,
            "volumeMm3": _round6(t_mm3),
            "volumeMl": _round6(t_ml),
            "bboxIjk": ckpt_manifest["bboxXYZ"],
            "nonEmptySlices": non_empty_slices,
            "nonEmptySliceCount": len(non_empty_slices),
            "sliceDigestsSha256": slice_digests,
            "logicalMaskSha256": logical_sha,
            "objectDigestSha256": obj_digest,
            "checkpointIndex": ckpt_manifest,
            "stagedCheckpointFileName": staged_name,
            "checkpointFileSha256": ckpt_sha,
            "checkpointFileByteLength": ckpt_bytes,
        }
        digest_records.append(
            {
                "segmentId": t_seg_id,
                "segmentNumber": t_num,
                "label": t_label,
                "logicalMaskSha256": logical_sha,
                "objectDigestSha256": obj_digest,
            }
        )
        territories_out.append(
            {
                "vesselSegmentId": v_seg_id,
                "vesselLabel": v_label,
                "territorySegmentId": t_seg_id,
                "territoryLabel": t_label,
                "voxelCount": t_voxels,
                "volumeMm3": _round6(t_mm3),
                "volumeMl": _round6(t_ml),
                "fractionOfOrgan": _round6(frac),
                "meanDistanceToVesselMm": mean_d,
                "maxDistanceToVesselMm": max_d,
                "stagedSegment": staged_seg,
            }
        )

    conserved = territory_voxel_sum == organ_voxels
    if not conserved:
        raise P1OperatorError(
            "INTERNAL_ERROR",
            f"Vascular territory conservation violated: sum={territory_voxel_sum} != organ={organ_voxels}.",
            details={"reason": "VOLUME_CONSERVATION_VIOLATED"},
        )

    # Pairwise overlap summary (guaranteed all disjoint by Voronoi partitioning)
    overlap_summary: list[dict[str, Any]] = []
    for i in range(len(territories_out)):
        ti = territories_out[i]["stagedSegment"]
        for j in range(i + 1, len(territories_out)):
            tj = territories_out[j]["stagedSegment"]
            overlap_summary.append(
                {
                    "segmentIds": [ti["segmentId"], tj["segmentId"]],
                    "segmentNumbers": [ti["segmentNumber"], tj["segmentNumber"]],
                    "segmentLabels": [ti["label"], tj["label"]],
                    "overlapVoxelCount": 0,
                    "overlapVolumeMm3": 0.0,
                    "overlapVolumeMl": 0.0,
                    "relation": "disjoint",
                }
            )

    content_digest = compute_collection_content_digest_sha256(
        regular_grid=canonical_grid, segments=digest_records
    )
    seg_logical_digest = _compute_segmentation_logical_digest(canonical_grid, digest_records)

    organ_vol_mm3 = organ_voxels * voxel_vol
    organ_vol_ml = organ_vol_mm3 / 1000.0
    computed_at = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")

    report_doc = {
        "schemaVersion": SCHEMA_VERSION,
        "organSegmentId": str(organ_seg["segmentId"]),
        "organVoxelCount": organ_voxels,
        "organVolumeMm3": _round6(organ_vol_mm3),
        "organVolumeMl": _round6(organ_vol_ml),
        "territoryVoxelSum": territory_voxel_sum,
        "conserved": conserved,
        "territories": [
            {k: v for k, v in t.items() if k != "stagedSegment"} for t in territories_out
        ],
        "centerline": centerline_out,
        "computedAt": computed_at,
    }
    report_bytes = json.dumps(report_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    report_name = "vascular-territory-report.json"
    report_sha = _atomic_write_bytes(output_dir / report_name, report_bytes)

    if emit_stderr:
        emit_stderr(
            f"[spatial-worker] vascular.territory organ={organ_voxels} "
            f"branches={len(territories_out)} conserved={conserved} centerline={centerline_out is not None}"
        )
    if emit_progress:
        emit_progress(100, "staged", "Vascular territory partitioning complete.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "organSegmentId": str(organ_seg["segmentId"]),
        "organVoxelCount": organ_voxels,
        "organVolumeMm3": _round6(organ_vol_mm3),
        "organVolumeMl": _round6(organ_vol_ml),
        "territoryVoxelSum": territory_voxel_sum,
        "conserved": conserved,
        "territories": territories_out,
        "overlapSummary": overlap_summary,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": seg_logical_digest,
        "centerline": centerline_out,
        "stagedReportFileName": report_name,
        "stagedReportSha256": report_sha,
        "stagedReportByteLength": len(report_bytes),
        "computedAt": computed_at,
    }
