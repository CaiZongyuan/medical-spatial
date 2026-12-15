"""Explicit physical point transforms & SimpleITK volume/mask resampling engine (MS-48 / SP-02.a).

Implements Medical Spatial plan §5.3, §8.1–8.2 & Decisions D04, D05, D07, T2:
- `spatial.transformPoint`: lightweight NumPy-only (zero SimpleITK/VTK import so the
  interactive worker pool stays clean!) ordered affine transform chain in LPS mm space
  with declared direction ('source-to-target' | 'target-to-source'), strict rejection of
  missing cross-frame transform evidence (SPATIAL_MISMATCH), invertibility checks
  (|det(A_3x3)| > 1e-12), and inverse round-trip error verification (<= 1e-6 mm).
- `spatial.resample`: lazy-loads SimpleITK inside the background worker to resample:
  1. Continuous volumes ('linear' | 'bspline' | 'nearest') with declared outsideValue
     and per-slice/uniform intensity rescale calibration into normalized C-contiguous
     little-endian [z, y, x] arrays.
  2. Binary segmentations strictly with label-preserving 'nearest' interpolation and
     outsideValue == 0, processing every segment independently (preserving overlaps and
     full label/coded-entry sets), encoding D05 8-slice Zstd checkpoints, canonical
     digests, volumes, and pairwise overlap summaries.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import math
import pathlib
from collections.abc import Callable
from typing import Any

import numpy as np

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    DEFAULT_GEOMETRY_TOLERANCE_MM,
    DTYPE_SPECS,
    SCHEMA_VERSION,
    GeometryValidationError,
    _decompose_orthogonal_affine,
    apply_affine_4x4,
    check_schema_version,
    describe_volume_array,
    euclidean_distance_3d,
    invert_affine_4x4,
    validate_affine_4x4,
    validate_regular_grid,
    voxel_to_world_lps,
)
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MaskCheckpointReader,
    MaskCodecError,
    encode_mask_checkpoint,
)
from .seg_import import (
    compute_collection_content_digest_sha256,
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)
from .spatial_compute import (
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)

SPATIAL_TRANSFORM_POINT_ALGORITHM_ID = "spatial.transform-point.affine-chain"
SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION = "1.0.0"

SPATIAL_RESAMPLE_ALGORITHM_ID = "spatial.resample.simpleitk"
SPATIAL_RESAMPLE_ALGORITHM_VERSION = "1.0.0"

DEFAULT_INVERSE_ROUNDTRIP_TOLERANCE_MM = 1e-6
STAGED_VOLUME_FILENAME = "resampled-volume.raw"

SUPPORTED_DIRECTIONS = frozenset({"source-to-target", "target-to-source"})
SUPPORTED_VOLUME_INTERPOLATIONS = frozenset({"nearest", "linear", "bspline"})
DTYPE_INTEGER_BOUNDS: dict[str, tuple[int, int]] = {
    "uint8": (0, 255),
    "int16": (-32768, 32767),
    "uint16": (0, 65535),
}


class SpatialTransformError(Exception):
    """Structured path-redacted error for spatial transform & resample operations."""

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
            f"Spatial transform operation failed with {code}.",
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


def _mat4_to_list(mat: np.ndarray) -> list[float]:
    return [_norm_zero(float(v)) for v in mat.reshape(16)]


def _parse_vec3(raw: Any, label: str) -> list[float]:
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"{label} must be a 3-element finite coordinate tuple.",
            details={"field": label},
        )
    out: list[float] = []
    for item in raw:
        if not _is_finite_number(item):
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"{label} contains a non-finite or non-numeric coordinate.",
                details={"field": label},
            )
        out.append(_norm_zero(float(item)))
    return out


def _compose_explicit_transforms(
    raw_transforms: Any,
    direction: str,
    *,
    same_frame: bool,
    source_frame_id: str,
    target_frame_id: str,
) -> tuple[
    np.ndarray,
    np.ndarray,
    np.ndarray,
    np.ndarray,
    list[dict[str, Any]],
    bool,
]:
    """Validate and compose ordered affine transforms in declared array order.

    Returns:
      (composite, inverse, source_to_target, target_to_source, applied_steps, is_identity)
    """
    if direction not in SUPPORTED_DIRECTIONS:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"Unsupported transform direction '{direction}'; expected 'source-to-target' or 'target-to-source'.",
            details={"field": "direction"},
        )

    if raw_transforms is None:
        steps_list: list[Any] = []
    elif isinstance(raw_transforms, list):
        steps_list = raw_transforms
    else:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "transforms must be an array of explicit affine4x4 transform steps.",
            details={"field": "transforms"},
        )

    if len(steps_list) > 32:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "transforms cannot exceed 32 chained steps.",
            details={"field": "transforms", "count": len(steps_list)},
        )

    if not same_frame and len(steps_list) == 0:
        raise SpatialTransformError(
            "SPATIAL_MISMATCH",
            f"Missing explicit cross-frame transform between source frame '{source_frame_id}' and target frame '{target_frame_id}'.",
            details={
                "reason": "MISSING_CROSS_FRAME_TRANSFORM",
                "sourceFrameId": source_frame_id,
                "targetFrameId": target_frame_id,
            },
            suggestions=[
                "Provide one or more explicit invertible affine4x4 transforms with declared direction ('source-to-target' or 'target-to-source')."
            ],
        )

    composite = np.eye(4, dtype=np.float64)
    applied_steps: list[dict[str, Any]] = []

    for idx, raw_step in enumerate(steps_list):
        if not isinstance(raw_step, dict):
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"transforms[{idx}] must be an object with kind='affine4x4' and matrix.",
                details={"field": f"transforms[{idx}]"},
            )
        kind = raw_step.get("kind", "affine4x4")
        if kind != "affine4x4":
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"transforms[{idx}].kind must be 'affine4x4' (got '{kind}').",
                details={"field": f"transforms[{idx}].kind"},
            )
        try:
            mat = validate_affine_4x4(raw_step.get("matrix"), f"transforms[{idx}].matrix")
        except GeometryValidationError as exc:
            raise SpatialTransformError(
                exc.code,
                exc.message,
                details=exc.details,
                suggestions=exc.suggestions,
            ) from exc

        det = float(np.linalg.det(mat[:3, :3]))
        if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"transforms[{idx}].matrix is singular (|det| <= 1e-12).",
                details={"field": f"transforms[{idx}].matrix", "determinant3x3": det},
            )

        raw_order_idx = raw_step.get("orderIndex")
        if raw_order_idx is not None:
            if not _is_strict_int(raw_order_idx) or raw_order_idx < 0:
                raise SpatialTransformError(
                    "INVALID_ARGUMENT",
                    f"transforms[{idx}].orderIndex must be a non-negative integer.",
                    details={"field": f"transforms[{idx}].orderIndex"},
                )
            order_idx = int(raw_order_idx)
        else:
            order_idx = idx

        step_entry: dict[str, Any] = {
            "applicationIndex": idx,
            "orderIndex": order_idx,
            "kind": "affine4x4",
            "matrix": _mat4_to_list(mat),
            "determinant3x3": _norm_zero(det),
        }
        raw_name = raw_step.get("name")
        if raw_name is not None:
            if not isinstance(raw_name, str) or not raw_name.strip():
                raise SpatialTransformError(
                    "INVALID_ARGUMENT",
                    f"transforms[{idx}].name must be a non-empty string when provided.",
                    details={"field": f"transforms[{idx}].name"},
                )
            step_entry["name"] = sanitize_public_text(raw_name.strip(), f"transform-{idx}")

        # Apply strictly in declared array order: T_{n-1} @ ... @ T_1 @ T_0
        composite = mat @ composite
        applied_steps.append(step_entry)

    comp_det = float(np.linalg.det(composite[:3, :3]))
    if not math.isfinite(comp_det) or abs(comp_det) <= AFFINE_SINGULARITY_EPSILON:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "Composed affine transform is singular (|det| <= 1e-12).",
            details={"reason": "SINGULAR_COMPOSITE_TRANSFORM", "determinant3x3": comp_det},
        )

    try:
        inverse = invert_affine_4x4(composite)
    except GeometryValidationError as exc:
        raise SpatialTransformError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc

    if direction == "source-to-target":
        source_to_target = composite
        target_to_source = inverse
    else:
        target_to_source = composite
        source_to_target = inverse

    is_identity = bool(np.allclose(composite, np.eye(4, dtype=np.float64), atol=1e-12, rtol=0.0))
    return composite, inverse, source_to_target, target_to_source, applied_steps, is_identity


def run_spatial_transform_point_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute `spatial.transformPoint` with pure NumPy (never imports SimpleITK/VTK)."""
    try:
        check_schema_version(raw_payload)
    except GeometryValidationError as exc:
        raise SpatialTransformError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc

    source_frame_id = raw_payload.get("sourceFrameId")
    target_frame_id = raw_payload.get("targetFrameId")
    if not isinstance(source_frame_id, str) or not source_frame_id.strip():
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "sourceFrameId must be a non-empty string.",
            details={"field": "sourceFrameId"},
        )
    if not isinstance(target_frame_id, str) or not target_frame_id.strip():
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "targetFrameId must be a non-empty string.",
            details={"field": "targetFrameId"},
        )
    source_frame_id = sanitize_public_text(source_frame_id.strip(), "source-frame")
    target_frame_id = sanitize_public_text(target_frame_id.strip(), "target-frame")

    unit = raw_payload.get("unit", "mm")
    if unit != "mm":
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"Unsupported unit '{unit}'; patient-space point transforms require unit='mm'.",
            details={"field": "unit"},
        )
    coord_sys = raw_payload.get("coordinateSystem", "LPS")
    if coord_sys != "LPS":
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"Unsupported coordinateSystem '{coord_sys}'; patient-space point transforms require coordinateSystem='LPS'.",
            details={"field": "coordinateSystem"},
        )

    direction = raw_payload.get("direction", "source-to-target")
    if not isinstance(direction, str) or direction not in SUPPORTED_DIRECTIONS:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "direction must be 'source-to-target' or 'target-to-source'.",
            details={"field": "direction"},
        )

    raw_points = raw_payload.get("points")
    if not isinstance(raw_points, list) or len(raw_points) < 1 or len(raw_points) > 10_000:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "points must be a non-empty array of 1..10000 3D coordinates.",
            details={"field": "points"},
        )
    points_lps = [_parse_vec3(pt, f"points[{idx}]") for idx, pt in enumerate(raw_points)]

    verify_inverse = raw_payload.get("verifyInverse", True)
    if not isinstance(verify_inverse, bool):
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "verifyInverse must be a boolean.",
            details={"field": "verifyInverse"},
        )

    inverse_tol = raw_payload.get("inverseToleranceMm", DEFAULT_INVERSE_ROUNDTRIP_TOLERANCE_MM)
    if not _is_finite_number(inverse_tol) or float(inverse_tol) <= 0.0:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "inverseToleranceMm must be a positive finite number.",
            details={"field": "inverseToleranceMm"},
        )
    inverse_tol_f = float(inverse_tol)

    same_frame = source_frame_id == target_frame_id
    composite, inverse, source_to_target, target_to_source, applied_steps, _ = (
        _compose_explicit_transforms(
            raw_payload.get("transforms", []),
            direction,
            same_frame=same_frame,
            source_frame_id=source_frame_id,
            target_frame_id=target_frame_id,
        )
    )

    input_frame_id = source_frame_id if direction == "source-to-target" else target_frame_id
    output_frame_id = target_frame_id if direction == "source-to-target" else source_frame_id

    entries: list[dict[str, Any]] = []
    transformed_points: list[list[float]] = []
    max_inv_err = 0.0

    for idx, pt in enumerate(points_lps):
        fwd = apply_affine_4x4(composite, pt)
        transformed_points.append(fwd)
        if verify_inverse:
            rt = apply_affine_4x4(inverse, fwd)
            err = euclidean_distance_3d(pt, rt)
            if err > max_inv_err:
                max_inv_err = err
            entries.append(
                {
                    "index": idx,
                    "inputPointLPS": pt,
                    "transformedPointLPS": fwd,
                    "roundtripPointLPS": rt,
                    "inverseErrorMm": _norm_zero(err),
                }
            )
        else:
            entries.append(
                {
                    "index": idx,
                    "inputPointLPS": pt,
                    "transformedPointLPS": fwd,
                    "roundtripPointLPS": None,
                    "inverseErrorMm": None,
                }
            )

    inverse_verified = (not verify_inverse) or (max_inv_err <= inverse_tol_f)
    if verify_inverse and not inverse_verified:
        raise SpatialTransformError(
            "WORKER_FAILED",
            f"Inverse transform round-trip error {max_inv_err:.3e} mm exceeded tolerance {inverse_tol_f:.3e} mm.",
            details={
                "reason": "INVERSE_ROUNDTRIP_TOLERANCE_EXCEEDED",
                "maxInverseErrorMm": max_inv_err,
                "inverseToleranceMm": inverse_tol_f,
            },
        )

    comp_det = float(np.linalg.det(composite[:3, :3]))
    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] spatial.transformPoint points={len(points_lps)} "
            f"direction={direction} transforms={len(applied_steps)} maxInvErrMm={max_inv_err:.3e}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "algorithmId": SPATIAL_TRANSFORM_POINT_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION,
        "sourceFrameId": source_frame_id,
        "targetFrameId": target_frame_id,
        "inputFrameId": input_frame_id,
        "outputFrameId": output_frame_id,
        "unit": "mm",
        "coordinateSystem": "LPS",
        "direction": direction,
        "transformCount": len(applied_steps),
        "appliedTransforms": applied_steps,
        "compositeMatrix": _mat4_to_list(composite),
        "inverseMatrix": _mat4_to_list(inverse),
        "sourceToTargetMatrix": _mat4_to_list(source_to_target),
        "targetToSourceMatrix": _mat4_to_list(target_to_source),
        "compositeDeterminant3x3": _norm_zero(comp_det),
        "verifyInverse": verify_inverse,
        "inverseToleranceMm": inverse_tol_f,
        "maxInverseErrorMm": _norm_zero(max_inv_err),
        "inverseVerified": inverse_verified,
        "points": entries,
        "transformedPoints": transformed_points,
    }


def _decompose_grid_for_sitk(
    grid: dict[str, Any],
    label: str,
) -> tuple[tuple[int, int, int], tuple[float, float, float], tuple[float, float, float], tuple[float, ...], np.ndarray]:
    mat = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    ok, origin, spacing, direction, reason = _decompose_orthogonal_affine(mat)
    if not ok or origin is None or spacing is None or direction is None:
        raise SpatialTransformError(
            "SPATIAL_MISMATCH",
            f"{label} affine cannot be represented as an orthogonal SimpleITK grid: {reason or 'non-orthogonal axes'}.",
            details={
                "reason": "NON_ORTHOGONAL_GRID",
                "gridLabel": label,
            },
            suggestions=[
                "Provide an orthogonal (non-sheared) patient LPS RegularGrid for SimpleITK resampling."
            ],
        )
    nx, ny, nz = grid["dimensionsXYZ"]
    return (int(nx), int(ny), int(nz)), origin, spacing, direction, mat


def _build_sitk_affine_transform(sitk_mod: Any, target_to_source: np.ndarray) -> Any:
    """Build a 3D SimpleITK AffineTransform mapping target physical LPS -> source physical LPS."""
    tx = sitk_mod.AffineTransform(3)
    tx.SetCenter((0.0, 0.0, 0.0))
    linear = tuple(float(v) for v in target_to_source[:3, :3].reshape(9))
    translation = tuple(float(v) for v in target_to_source[:3, 3])
    tx.SetMatrix(linear)
    tx.SetTranslation(translation)
    return tx


def _count_outside_target_voxels(
    src_dims: tuple[int, int, int],
    tgt_dims: tuple[int, int, int],
    src_affine: np.ndarray,
    tgt_affine: np.ndarray,
    target_to_source: np.ndarray,
    *,
    is_nearest: bool,
) -> int:
    """Count target voxels whose pullback source index falls outside the source image domain."""
    src_nx, src_ny, src_nz = src_dims
    tgt_nx, tgt_ny, tgt_nz = tgt_dims
    inv_src = invert_affine_4x4(src_affine)
    # Maps target voxel index [i, j, k, 1] -> source continuous voxel index [si, sj, sk, 1]
    idx_map = inv_src @ target_to_source @ tgt_affine

    # Match ITK ImageFunction::IsInsideBuffer bounds:
    # Nearest neighbor rounds continuous index ([-0.5, N - 0.5)), while continuous
    # interpolators check [0, N - 1] (with tiny floating-point tolerance).
    eps = 1e-6
    if is_nearest:
        lo = -0.5 - eps
        hi_x = src_nx - 0.5 + eps
        hi_y = src_ny - 0.5 + eps
        hi_z = src_nz - 0.5 + eps
    else:
        lo = -eps
        hi_x = (src_nx - 1) + eps
        hi_y = (src_ny - 1) + eps
        hi_z = (src_nz - 1) + eps

    xs = np.arange(tgt_nx, dtype=np.float64)[None, :]
    ys = np.arange(tgt_ny, dtype=np.float64)[:, None]
    base_sx = idx_map[0, 0] * xs + idx_map[0, 1] * ys + idx_map[0, 3]
    base_sy = idx_map[1, 0] * xs + idx_map[1, 1] * ys + idx_map[1, 3]
    base_sz = idx_map[2, 0] * xs + idx_map[2, 1] * ys + idx_map[2, 3]

    outside_count = 0
    for z in range(tgt_nz):
        sx = base_sx + idx_map[0, 2] * z
        sy = base_sy + idx_map[1, 2] * z
        sz = base_sz + idx_map[2, 2] * z
        inside = (
            (sx >= lo)
            & (sx <= hi_x)
            & (sy >= lo)
            & (sy <= hi_y)
            & (sz >= lo)
            & (sz <= hi_z)
        )
        outside_count += int(tgt_nx * tgt_ny - int(np.count_nonzero(inside)))
    return outside_count


def _decode_padded_bbox_mask(
    reader: MaskCheckpointReader,
) -> tuple[np.ndarray, tuple[int, int, int]]:
    """Decode a non-empty D05 checkpoint into a 1-voxel-padded uint8 {0,1} bbox array.

    Padding the tight bbox by 1 voxel (clamped to grid bounds) ensures zero-boundary
    equivalence with full-volume nearest-neighbor resampling while keeping memory
    proportional to the segment's tight bounding box.
    """
    assert reader.bbox is not None
    x0, x1, y0, y1, z0, z1 = reader.bbox
    pad_x0 = max(0, x0 - 1)
    pad_x1 = min(reader.nx, x1 + 1)
    pad_y0 = max(0, y0 - 1)
    pad_y1 = min(reader.ny, y1 + 1)
    pad_z0 = max(0, z0 - 1)
    pad_z1 = min(reader.nz, z1 + 1)

    plx = pad_x1 - pad_x0
    ply = pad_y1 - pad_y0
    plz = pad_z1 - pad_z0

    buf = np.zeros((plz, ply, plx), dtype=np.uint8)
    dx = x0 - pad_x0
    dy = y0 - pad_y0
    dz = z0 - pad_z0

    for local_z in range(reader.lz):
        crop_slice = reader.read_local_crop_slice(local_z)
        buf[dz + local_z, dy : dy + (y1 - y0), dx : dx + (x1 - x0)] = crop_slice

    return buf, (pad_x0, pad_y0, pad_z0)


def _compute_overlap_from_masks(
    seg_records: list[dict[str, Any]],
    masks_by_id: dict[str, np.ndarray | None],
    voxel_volume_mm3: float,
) -> list[dict[str, Any]]:
    """Compute pairwise overlap summary across all segments (sorted by segmentNumber)."""
    ordered = sorted(seg_records, key=lambda item: int(item["segmentNumber"]))
    summary: list[dict[str, Any]] = []
    for i in range(len(ordered)):
        seg_a = ordered[i]
        id_a = str(seg_a["segmentId"])
        num_a = int(seg_a["segmentNumber"])
        label_a = str(seg_a["label"])
        cnt_a = int(seg_a["voxelCount"])
        mask_a = masks_by_id.get(id_a)
        for j in range(i + 1, len(ordered)):
            seg_b = ordered[j]
            id_b = str(seg_b["segmentId"])
            num_b = int(seg_b["segmentNumber"])
            label_b = str(seg_b["label"])
            cnt_b = int(seg_b["voxelCount"])
            mask_b = masks_by_id.get(id_b)

            if mask_a is None or mask_b is None or cnt_a == 0 or cnt_b == 0:
                ov_count = 0
            else:
                ov_count = int(np.count_nonzero((mask_a > 0) & (mask_b > 0)))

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

            summary.append(
                {
                    "segmentIds": [id_a, id_b],
                    "segmentNumbers": [num_a, num_b],
                    "segmentLabels": [label_a, label_b],
                    "overlapVoxelCount": ov_count,
                    "overlapVolumeMm3": _norm_zero(round(ov_mm3, 6)),
                    "overlapVolumeMl": _norm_zero(round(ov_ml, 6)),
                    "relation": relation,
                }
            )
    return summary


def _resolve_path_bounded(
    raw_path: Any,
    label: str,
    *,
    allowed_root: Any,
    extra_root: Any,
    extra_root_label: str,
    must_exist: bool,
) -> pathlib.Path:
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"{label} must be a non-empty path.",
            details={"field": label},
        )
    extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(extra_root, str) and extra_root.strip():
        extra_roots.append((extra_root_label, extra_root.strip()))
    try:
        resolved = _resolve_authorized_path(
            raw_path,
            allowed_root=allowed_root if isinstance(allowed_root, str) and allowed_root.strip() else None,
            label=label,
            extra_roots=extra_roots or None,
        )
    except DicomDecodeError as exc:
        raise SpatialTransformError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc
    if must_exist and not resolved.is_file():
        raise SpatialTransformError(
            "RESOURCE_NOT_FOUND",
            f"{label} does not exist as a readable file.",
            details={"field": label},
        )
    return resolved


def run_spatial_resample_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute `spatial.resample` via SimpleITK for continuous volumes or binary segmentations."""
    try:
        check_schema_version(raw_payload)
    except GeometryValidationError as exc:
        raise SpatialTransformError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc

    source_kind = raw_payload.get("sourceKind")
    if source_kind not in ("volume", "segmentation"):
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"Unsupported sourceKind '{source_kind}'; expected 'volume' or 'segmentation'.",
            details={"field": "sourceKind"},
        )

    try:
        source_grid = validate_regular_grid(raw_payload.get("sourceGrid"))
        target_grid = validate_regular_grid(raw_payload.get("targetGrid"))
    except GeometryValidationError as exc:
        raise SpatialTransformError(
            exc.code,
            exc.message,
            details=exc.details,
            suggestions=exc.suggestions,
        ) from exc

    # Validate output directory boundary before allocating anything.
    raw_output_dir = raw_payload.get("outputDir")
    raw_allowed_root = raw_payload.get("allowedRoot")
    raw_allowed_input_root = raw_payload.get("allowedInputRoot")
    raw_allowed_output_root = raw_payload.get("allowedOutputRoot")

    output_dir = _resolve_path_bounded(
        raw_output_dir,
        "outputDir",
        allowed_root=raw_allowed_root,
        extra_root=raw_allowed_output_root,
        extra_root_label="allowedOutputRoot",
        must_exist=False,
    )

    tolerance_mm = raw_payload.get("toleranceMm", DEFAULT_GEOMETRY_TOLERANCE_MM)
    if not _is_finite_number(tolerance_mm) or float(tolerance_mm) <= 0.0:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "toleranceMm must be a positive finite number.",
            details={"field": "toleranceMm"},
        )
    tolerance_mm_f = float(tolerance_mm)

    interpolation = raw_payload.get("interpolation")
    if not isinstance(interpolation, str) or interpolation not in SUPPORTED_VOLUME_INTERPOLATIONS:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            f"Unsupported interpolation '{interpolation}'; expected 'nearest', 'linear', or 'bspline'.",
            details={"field": "interpolation"},
        )

    outside_value = raw_payload.get("outsideValue")
    if not _is_finite_number(outside_value):
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "outsideValue must be a finite number.",
            details={"field": "outsideValue"},
        )
    outside_value_f = float(outside_value)

    if source_kind == "segmentation":
        if interpolation != "nearest":
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"Binary segmentation resampling requires label-preserving interpolation='nearest' (received '{interpolation}').",
                details={
                    "reason": "NON_LABEL_PRESERVING_INTERPOLATION_FOR_MASK",
                    "interpolation": interpolation,
                },
                suggestions=[
                    "Use interpolation='nearest' to preserve strict binary {0, 1} label semantics."
                ],
            )
        if outside_value_f != 0.0:
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"Binary segmentation resampling requires outsideValue=0 (received {outside_value_f}).",
                details={
                    "reason": "NON_ZERO_OUTSIDE_VALUE_FOR_BINARY_MASK",
                    "outsideValue": outside_value_f,
                },
                suggestions=["Set outsideValue=0 for binary segmentation resampling."],
            )

    # Cross-frame check & explicit transform composition
    src_frame_id = str(source_grid["spatial"]["frameId"])
    tgt_frame_id = str(target_grid["spatial"]["frameId"])
    src_uid = source_grid["spatial"].get("dicomFrameOfReferenceUID")
    tgt_uid = target_grid["spatial"].get("dicomFrameOfReferenceUID")
    same_uid = src_uid is None or tgt_uid is None or src_uid == tgt_uid
    same_frame = (src_frame_id == tgt_frame_id) and same_uid

    raw_tx = raw_payload.get("transform")
    if raw_tx is None:
        tx_direction = "source-to-target"
        tx_steps: list[Any] = []
    elif isinstance(raw_tx, dict):
        tx_direction = raw_tx.get("direction", "source-to-target")
        tx_steps = raw_tx.get("transforms", [])
    else:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "transform must be an object with direction and transforms.",
            details={"field": "transform"},
        )

    _, _, source_to_target, target_to_source, applied_steps, is_identity = (
        _compose_explicit_transforms(
            tx_steps,
            tx_direction,
            same_frame=same_frame,
            source_frame_id=src_frame_id,
            target_frame_id=tgt_frame_id,
        )
    )

    # Verify both grids are orthogonal and representable in SimpleITK
    src_dims, src_origin, src_spacing, src_direction, src_affine = _decompose_grid_for_sitk(
        source_grid, "sourceGrid"
    )
    tgt_dims, tgt_origin, tgt_spacing, tgt_direction, tgt_affine = _decompose_grid_for_sitk(
        target_grid, "targetGrid"
    )

    # Pre-allocation resource budget check
    budget_bytes, reserved_bytes, available_heavy, _ = resolve_worker_memory_budget(
        raw_payload.get("limits")
    )
    src_voxels = src_dims[0] * src_dims[1] * src_dims[2]
    tgt_voxels = tgt_dims[0] * tgt_dims[1] * tgt_dims[2]
    if source_kind == "volume":
        _, tgt_bpv = DTYPE_SPECS[target_grid["dtype"]]
        estimated_bytes = src_voxels * 4 + tgt_voxels * (4 + tgt_bpv)
    else:
        estimated_bytes = tgt_voxels * 2 + 65_536

    if estimated_bytes > available_heavy:
        raise SpatialTransformError(
            "LIMIT_EXCEEDED",
            f"spatial.resample estimated {estimated_bytes} bytes exceeds available heavy worker budget of {available_heavy} bytes.",
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": estimated_bytes,
                "budgetBytes": budget_bytes,
                "reservedInteractiveBytes": reserved_bytes,
                "availableHeavyBytes": available_heavy,
            },
            suggestions=[
                "Resample onto a coarser target grid or crop to a smaller ROI.",
                "Increase MS_WORKER_MAX_MEMORY_BYTES if workstation RAM permits.",
            ],
        )

    if is_cancelled is not None and is_cancelled():
        cleanup_staging_temp_files(output_dir)
        raise SpatialTransformError(
            "CANCELLED",
            "spatial.resample was cancelled before resampling started.",
            details={"reason": "JOB_CANCELLED"},
        )

    if emit_progress is not None:
        emit_progress(5, "loading-simpleitk", "Loading SimpleITK resampling runtime.")

    # Lazy import SimpleITK only inside background spatial.resample execution!
    import SimpleITK as sitk

    sitk_tx = _build_sitk_affine_transform(sitk, target_to_source)
    interp_map = {
        "nearest": sitk.sitkNearestNeighbor,
        "linear": sitk.sitkLinear,
        "bspline": sitk.sitkBSpline,
    }
    sitk_interp = interp_map[interpolation]

    # Reference image defines target sampling grid geometry in SimpleITK
    ref_img = sitk.Image(tgt_dims[0], tgt_dims[1], tgt_dims[2], sitk.sitkUInt8)
    ref_img.SetOrigin(tgt_origin)
    ref_img.SetSpacing(tgt_spacing)
    ref_img.SetDirection(tgt_direction)

    transform_summary = {
        "isIdentity": is_identity,
        "direction": tx_direction,
        "transformCount": len(applied_steps),
        "appliedTransforms": applied_steps,
        "sourceToTargetMatrix": _mat4_to_list(source_to_target),
        "targetToSourceMatrix": _mat4_to_list(target_to_source),
    }

    computed_at = (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )

    output_dir.mkdir(parents=True, exist_ok=True)

    # --- Branch A: Continuous Volume Resampling ---
    if source_kind == "volume":
        tgt_dtype_name = target_grid["dtype"]
        if tgt_dtype_name in DTYPE_INTEGER_BOUNDS:
            lo_bound, hi_bound = DTYPE_INTEGER_BOUNDS[tgt_dtype_name]
            if outside_value_f < lo_bound or outside_value_f > hi_bound:
                raise SpatialTransformError(
                    "INVALID_ARGUMENT",
                    f"outsideValue ({outside_value_f}) falls outside the representable range [{lo_bound}, {hi_bound}] of integer dtype '{tgt_dtype_name}'.",
                    details={
                        "reason": "OUTSIDE_VALUE_OUT_OF_DTYPE_RANGE",
                        "dtype": tgt_dtype_name,
                        "outsideValue": _norm_zero(outside_value_f),
                        "minAllowed": lo_bound,
                        "maxAllowed": hi_bound,
                    },
                    suggestions=[
                        'Use outputDtype="float32" or choose an outsideValue within the target integer dtype range.'
                    ],
                )

        vol_spec = raw_payload.get("volume")
        if not isinstance(vol_spec, dict):
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                "volume descriptor is required when sourceKind='volume'.",
                details={"field": "volume"},
            )
        vol_path = _resolve_path_bounded(
            vol_spec.get("volumeBinaryPath"),
            "volume.volumeBinaryPath",
            allowed_root=raw_allowed_root,
            extra_root=raw_allowed_input_root,
            extra_root_label="allowedInputRoot",
            must_exist=True,
        )

        src_np_dtype, src_bpv = DTYPE_SPECS[source_grid["dtype"]]
        expected_src_bytes = src_voxels * src_bpv
        actual_src_bytes = vol_path.stat().st_size
        if actual_src_bytes != expected_src_bytes:
            raise SpatialTransformError(
                "CORRUPT_ASSET",
                f"Source volume binary byteLength ({actual_src_bytes}) does not match expected {expected_src_bytes}.",
                details={
                    "reason": "VOLUME_BYTE_LENGTH_MISMATCH",
                    "expectedByteLength": expected_src_bytes,
                    "actualByteLength": actual_src_bytes,
                },
            )

        if emit_progress is not None:
            emit_progress(20, "reading-volume", "Reading and calibrating source volume.")

        raw_arr = np.fromfile(vol_path, dtype=np.dtype(src_np_dtype).newbyteorder("<"))
        raw_arr = raw_arr.reshape((src_dims[2], src_dims[1], src_dims[0]))
        vol_f32 = raw_arr.astype(np.float32, copy=True)

        # Apply intensity calibration (per-slice rescale or uniform slope/intercept)
        slice_rescale = vol_spec.get("sliceRescale")
        if isinstance(slice_rescale, list) and len(slice_rescale) > 0:
            for entry in slice_rescale:
                if not isinstance(entry, dict):
                    continue
                zi = entry.get("zIndex")
                slope = entry.get("slope")
                intercept = entry.get("intercept")
                if (
                    _is_strict_int(zi)
                    and 0 <= zi < src_dims[2]
                    and _is_finite_number(slope)
                    and _is_finite_number(intercept)
                ):
                    s_f = float(slope)
                    i_f = float(intercept)
                    if s_f != 1.0 or i_f != 0.0:
                        vol_f32[zi] = vol_f32[zi] * s_f + i_f
        else:
            slope = vol_spec.get("rescaleSlope", 1.0)
            intercept = vol_spec.get("rescaleIntercept", 0.0)
            s_f = float(slope) if _is_finite_number(slope) else 1.0
            i_f = float(intercept) if _is_finite_number(intercept) else 0.0
            if s_f != 1.0 or i_f != 0.0:
                vol_f32 = vol_f32 * s_f + i_f

        if is_cancelled is not None and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise SpatialTransformError(
                "CANCELLED",
                "spatial.resample cancelled before SimpleITK volume resample.",
                details={"reason": "JOB_CANCELLED"},
            )

        if emit_progress is not None:
            emit_progress(50, "resampling-volume", f"Resampling volume via SimpleITK ({interpolation}).")

        sitk_src = sitk.GetImageFromArray(vol_f32)
        sitk_src.SetOrigin(src_origin)
        sitk_src.SetSpacing(src_spacing)
        sitk_src.SetDirection(src_direction)

        sitk_out = sitk.Resample(
            sitk_src,
            ref_img,
            sitk_tx,
            sitk_interp,
            outside_value_f,
            sitk.sitkFloat32,
        )
        out_f32 = sitk.GetArrayFromImage(sitk_out)  # shape (tgt_nz, tgt_ny, tgt_nx)

        tgt_dtype_name = target_grid["dtype"]
        tgt_np_dtype, _ = DTYPE_SPECS[tgt_dtype_name]
        if tgt_dtype_name in DTYPE_INTEGER_BOUNDS:
            lo_bound, hi_bound = DTYPE_INTEGER_BOUNDS[tgt_dtype_name]
            out_min = float(np.min(out_f32))
            out_max = float(np.max(out_f32))
            if out_min < lo_bound - 1e-5 or out_max > hi_bound + 1e-5:
                raise SpatialTransformError(
                    "INVALID_ARGUMENT",
                    f"Resampled intensity range [{out_min:.4f}, {out_max:.4f}] exceeds the representable range [{lo_bound}, {hi_bound}] of integer dtype '{tgt_dtype_name}'.",
                    details={
                        "reason": "RESAMPLED_VALUES_OUT_OF_DTYPE_RANGE",
                        "dtype": tgt_dtype_name,
                        "actualMin": _norm_zero(out_min),
                        "actualMax": _norm_zero(out_max),
                        "minAllowed": lo_bound,
                        "maxAllowed": hi_bound,
                    },
                    suggestions=[
                        'Set outputDtype="float32" (or omit outputDtype for calibrated volumes) to preserve full intensity range without silent clamping.'
                    ],
                )
            out_arr = np.rint(out_f32).astype(
                np.dtype(tgt_np_dtype).newbyteorder("<"), copy=False
            )
        else:
            out_arr = out_f32.astype(np.dtype(np.float32).newbyteorder("<"), copy=False)
        out_arr = np.ascontiguousarray(out_arr)

        outside_voxel_count = _count_outside_target_voxels(
            src_dims,
            tgt_dims,
            src_affine,
            tgt_affine,
            target_to_source,
            is_nearest=(interpolation == "nearest"),
        )

        if emit_progress is not None:
            emit_progress(85, "staging-volume", "Staging normalized resampled volume asset.")

        out_bytes = out_arr.tobytes(order="C")
        out_sha256 = hashlib.sha256(out_bytes).hexdigest()
        staged_path = output_dir / STAGED_VOLUME_FILENAME
        _atomic_write_bytes(staged_path, out_bytes)

        arr_descriptor = describe_volume_array(
            target_grid,
            max_allocation_bytes=max(len(out_bytes), available_heavy),
        )
        val_min = _norm_zero(float(np.min(out_arr)))
        val_max = _norm_zero(float(np.max(out_arr)))

        raw_unit = vol_spec.get("intensityUnit")
        intensity_unit = (
            sanitize_public_text(raw_unit.strip(), "intensity")
            if isinstance(raw_unit, str) and raw_unit.strip()
            else None
        )

        if emit_stderr is not None:
            emit_stderr(
                f"[spatial-worker] spatial.resample volume interp={interpolation} "
                f"outside={outside_value_f} outDims={tgt_dims} sha256={out_sha256[:12]}"
            )
        if emit_progress is not None:
            emit_progress(100, "staged", "Resampled volume staged for Core verification.")

        return {
            "schemaVersion": SCHEMA_VERSION,
            "status": "ok",
            "sourceKind": "volume",
            "algorithmId": SPATIAL_RESAMPLE_ALGORITHM_ID,
            "algorithmVersion": SPATIAL_RESAMPLE_ALGORITHM_VERSION,
            "simpleItkVersion": str(sitk.__version__),
            "interpolation": interpolation,
            "outsideValue": _norm_zero(outside_value_f),
            "toleranceMm": tolerance_mm_f,
            "sourceGrid": source_grid,
            "targetGrid": target_grid,
            "transform": transform_summary,
            "computedAt": computed_at,
            "stagedVolumeFileName": STAGED_VOLUME_FILENAME,
            "stagedVolumeSha256": out_sha256,
            "stagedVolumeByteLength": len(out_bytes),
            "arrayDescriptor": arr_descriptor,
            "intensityUnit": intensity_unit,
            "valueRange": {"min": val_min, "max": val_max},
            "outsideVoxelCount": outside_voxel_count,
        }

    # --- Branch B: Binary Segmentation Resampling (strictly label-preserving nearest) ---
    raw_segments = raw_payload.get("segments")
    if not isinstance(raw_segments, list) or len(raw_segments) == 0:
        raise SpatialTransformError(
            "INVALID_ARGUMENT",
            "segments must be a non-empty array when sourceKind='segmentation'.",
            details={"field": "segments"},
        )

    # Normalize target grid dtype to uint8 for binary segmentation checkpoints
    seg_target_grid = dict(target_grid)
    seg_target_grid["dtype"] = "uint8"
    tgt_voxel_vol_mm3 = abs(float(np.linalg.det(tgt_affine[:3, :3])))

    segments_out: list[dict[str, Any]] = []
    resampled_masks_by_id: dict[str, np.ndarray | None] = {}
    total_segs = len(raw_segments)

    for seg_idx, raw_seg in enumerate(raw_segments):
        if is_cancelled is not None and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise SpatialTransformError(
                "CANCELLED",
                "spatial.resample cancelled at segment boundary.",
                details={"reason": "JOB_CANCELLED", "completedSegments": seg_idx},
            )

        if not isinstance(raw_seg, dict):
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"segments[{seg_idx}] must be a JSON object.",
            )

        segment_id = str(raw_seg.get("segmentId") or "").strip()
        segment_number = raw_seg.get("segmentNumber")
        label = str(raw_seg.get("label") or "").strip()
        manifest = raw_seg.get("checkpointManifest")
        ckpt_path_raw = raw_seg.get("checkpointPayloadPath")
        expected_src_logical_sha = raw_seg.get("sourceLogicalMaskSha256")

        if not segment_id or not _is_strict_int(segment_number) or segment_number < 1 or not label:
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"segments[{seg_idx}] is missing valid segmentId, segmentNumber, or label.",
            )

        if emit_progress is not None:
            pct = 15 + int(70 * (seg_idx / max(1, total_segs)))
            emit_progress(
                pct,
                "resampling-segment",
                f"Resampling binary segment '{label}' ({seg_idx + 1}/{total_segs}) via nearest-neighbor.",
            )

        if not isinstance(manifest, dict):
            raise SpatialTransformError(
                "INVALID_ARGUMENT",
                f"Segment '{segment_id}' is missing checkpointManifest.",
            )

        is_src_empty = bool(manifest.get("empty"))
        if is_src_empty:
            out_mask_u8 = np.zeros((tgt_dims[2], tgt_dims[1], tgt_dims[0]), dtype=np.uint8)
        else:
            if not isinstance(ckpt_path_raw, str) or not ckpt_path_raw.strip():
                raise SpatialTransformError(
                    "CORRUPT_ASSET",
                    f"Non-empty segment '{segment_id}' is missing checkpointPayloadPath.",
                )
            resolved_ckpt = _resolve_path_bounded(
                ckpt_path_raw,
                f"segments[{seg_idx}].checkpointPayloadPath",
                allowed_root=raw_allowed_root,
                extra_root=raw_allowed_input_root,
                extra_root_label="allowedInputRoot",
                must_exist=True,
            )

            try:
                payload_bytes = resolved_ckpt.read_bytes()
                reader = MaskCheckpointReader(manifest, payload_bytes)
                if (
                    isinstance(expected_src_logical_sha, str)
                    and reader.manifest.get("logicalMaskSha256") != expected_src_logical_sha
                ):
                    raise SpatialTransformError(
                        "CORRUPT_ASSET",
                        f"Segment '{segment_id}' checkpoint logicalMaskSha256 does not match expected source digest.",
                        details={"reason": "SOURCE_DIGEST_MISMATCH", "segmentId": segment_id},
                    )
                padded_mask, (pad_x0, pad_y0, pad_z0) = _decode_padded_bbox_mask(reader)
            except MaskCodecError as exc:
                raise SpatialTransformError(
                    exc.code,
                    exc.message,
                    details=exc.details,
                    suggestions=exc.suggestions,
                ) from exc

            padded_origin = tuple(
                float(v)
                for v in voxel_to_world_lps(source_grid, [float(pad_x0), float(pad_y0), float(pad_z0)])
            )
            seg_sitk = sitk.GetImageFromArray(padded_mask)
            seg_sitk.SetOrigin(padded_origin)
            seg_sitk.SetSpacing(src_spacing)
            seg_sitk.SetDirection(src_direction)

            resampled_sitk = sitk.Resample(
                seg_sitk,
                ref_img,
                sitk_tx,
                sitk.sitkNearestNeighbor,
                0,
                sitk.sitkUInt8,
            )
            out_mask_u8 = (sitk.GetArrayFromImage(resampled_sitk) > 0).astype(np.uint8, copy=False)

        slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(out_mask_u8)
        category = raw_seg.get("segmentedPropertyCategory")
        prop_type = raw_seg.get("segmentedPropertyType")
        obj_digest = compute_object_digest_sha256(
            regular_grid=seg_target_grid,
            segment_id=segment_id,
            segment_number=int(segment_number),
            label=label,
            category=category if isinstance(category, dict) else None,
            prop_type=prop_type if isinstance(prop_type, dict) else None,
            slice_digests=slice_digests,
        )

        try:
            ckpt_manifest, ckpt_bytes = encode_mask_checkpoint(
                out_mask_u8,
                reference_grid=seg_target_grid,
                segment_number=int(segment_number),
                segment_label=label,
                codec=DEFAULT_MASK_CODEC,
                compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
                chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
                precomputed_logical_mask_sha256=logical_sha,
            )
        except MaskCodecError as exc:
            raise SpatialTransformError(
                exc.code,
                exc.message,
                details=exc.details,
                suggestions=exc.suggestions,
            ) from exc

        voxel_count = int(ckpt_manifest["voxelCount"])
        vol_mm3 = voxel_count * tgt_voxel_vol_mm3
        vol_ml = vol_mm3 / 1000.0
        non_empty_slices = [
            int(z) for z in range(tgt_dims[2]) if bool(np.any(out_mask_u8[z]))
        ]
        zero_filled_count = int(tgt_dims[2] - len(non_empty_slices))

        staged_ckpt_name: str | None = None
        ckpt_sha256: str | None = None
        ckpt_byte_len = 0
        if not ckpt_manifest["empty"]:
            safe_file_stem = "".join(
                ch if (ch.isalnum() or ch in ("-", "_")) else "-" for ch in segment_id
            )[:64]
            staged_ckpt_name = f"resampled-seg-{int(segment_number)}-{safe_file_stem}.d05.zst"
            _atomic_write_bytes(output_dir / staged_ckpt_name, ckpt_bytes)
            ckpt_sha256 = hashlib.sha256(ckpt_bytes).hexdigest()
            ckpt_byte_len = len(ckpt_bytes)
            resampled_masks_by_id[segment_id] = out_mask_u8
        else:
            resampled_masks_by_id[segment_id] = None

        seg_entry: dict[str, Any] = {
            "segmentId": segment_id,
            "segmentNumber": int(segment_number),
            "label": label,
            "voxelCount": voxel_count,
            "volumeMm3": _norm_zero(round(vol_mm3, 6)),
            "volumeMl": _norm_zero(round(vol_ml, 6)),
            "bboxIjk": ckpt_manifest["bboxXYZ"],
            "nonEmptySlices": non_empty_slices,
            "nonEmptySliceCount": len(non_empty_slices),
            "referencedFrameCount": len(non_empty_slices),
            "zeroFilledSliceCount": zero_filled_count,
            "sliceDigestsSha256": slice_digests,
            "logicalMaskSha256": logical_sha,
            "objectDigestSha256": obj_digest,
            "checkpointIndex": ckpt_manifest,
            "stagedCheckpointFileName": staged_ckpt_name,
            "checkpointFileSha256": ckpt_sha256,
            "checkpointFileByteLength": ckpt_byte_len,
        }
        for opt_key in (
            "description",
            "algorithmType",
            "algorithmName",
            "segmentedPropertyCategory",
            "segmentedPropertyType",
        ):
            if raw_seg.get(opt_key) is not None:
                seg_entry[opt_key] = raw_seg[opt_key]

        segments_out.append(seg_entry)

    overlap_summary = _compute_overlap_from_masks(
        segments_out,
        resampled_masks_by_id,
        tgt_voxel_vol_mm3,
    )
    content_digest = compute_collection_content_digest_sha256(
        regular_grid=seg_target_grid,
        segments=segments_out,
    )
    seg_digest_input = {
        "version": 1,
        "grid": seg_target_grid,
        "segments": [
            {
                "segmentNumber": s["segmentNumber"],
                "segmentLabel": s["label"],
                "logicalMaskSha256": s["logicalMaskSha256"],
            }
            for s in sorted(segments_out, key=lambda item: int(item["segmentNumber"]))
        ],
    }
    segmentation_logical_digest = hashlib.sha256(
        json.dumps(seg_digest_input, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).hexdigest()

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] spatial.resample segmentation segments={len(segments_out)} "
            f"outDims={tgt_dims} logicalDigest={segmentation_logical_digest[:12]}"
        )
    if emit_progress is not None:
        emit_progress(100, "staged", "Resampled segmentation D05 checkpoints staged for Core verification.")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "sourceKind": "segmentation",
        "algorithmId": SPATIAL_RESAMPLE_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_RESAMPLE_ALGORITHM_VERSION,
        "simpleItkVersion": str(sitk.__version__),
        "interpolation": interpolation,
        "outsideValue": _norm_zero(outside_value_f),
        "toleranceMm": tolerance_mm_f,
        "sourceGrid": source_grid,
        "targetGrid": seg_target_grid,
        "transform": transform_summary,
        "computedAt": computed_at,
        "segmentCount": len(segments_out),
        "segments": segments_out,
        "overlapSummary": overlap_summary,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": segmentation_logical_digest,
    }
