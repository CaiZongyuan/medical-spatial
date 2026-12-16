"""Closed vector contours, polygon fill/erase/scissors, local binary patches, and atomic mutex partitions.

Implements Medical Spatial MS-22 (ANN-01.c, docs/plan.md §3.4, §7.1–7.3; Decisions D05, T2):
- Deterministic closed polygon rasterization on axial, coronal, and sagittal slices using exact
  RegularGrid voxelToWorld affine voxel centers (supports anisotropic and oblique grids).
- Strict pre-mutation geometric and policy validation with zero partial success and structured
  per-object failure diagnostics (`details.failedObjects`):
  - < 3 vertices, non-finite coordinates, degenerate/collinear/zero-area polygons (<= 1e-6 mm^2)
  - non-unit or plane-mismatched normalLPS
  - non-coplanar vertices (> 1e-3 mm from target slice plane)
  - out-of-volume-bounds or out-of-ROI voxels
  - unauthorized target or mutually-exclusive neighbor segments
  - mismatched expected pre-value region digest / bits on local binary patches
- Atomic multi-object updates for mutually-exclusive partition groups committed in ONE revision,
  with per-object XOR patches + region pre/post digests enabling bit-for-bit atomic inversion.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import math
import pathlib
from collections.abc import Callable
from typing import Any

import numpy as np

from .annotation import (
    AnnotationError,
    XOR_PATCH_MAGIC,
    _classify_overlap_relation,
    _compute_segmentation_logical_digest,
    _decode_segment_full_mask,
    _is_finite_number,
    _is_strict_int,
    _logical_mask_sha256_from_slice_digests,
    _read_segment_slices_selective,
    count_voxels_outside_roi_polygon,
    decode_xor_patch,
    encode_optimal_xor_patch,
)
from .dicom_decode import (
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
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
)
from .seg_import import (
    compute_canonical_slice_digest,
    compute_collection_content_digest_sha256,
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)

MAX_POLYGON_VERTICES = 4096
MAX_CONTOUR_CANDIDATE_PIXELS = 4_000_000
COPLANARITY_TOLERANCE_MM = 1e-3
MIN_POLYGON_AREA_MM2 = 1e-6
NORMAL_UNIT_TOLERANCE = 1e-3
NORMAL_ALIGNMENT_DOT_MIN = 1.0 - 1e-4
EDGE_INCLUSION_EPSILON_MM = 1e-9

VALID_CONTOUR_ACTIONS = frozenset(
    ("fill", "erase", "scissors-keep-inside", "scissors-cut-inside")
)
VALID_PARTITION_MODES = frozenset(("allow-overlap", "mutually-exclusive"))


def _obj_diag(
    segment_id: str,
    code: str,
    reason: str,
    message: str,
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "segmentId": segment_id,
        "code": code,
        "reason": reason,
        "message": message,
    }
    if details:
        entry["details"] = details
    return entry


def compute_region_packed_bytes(region_zyx: np.ndarray) -> bytes:
    """Pack a 3D binary region [lz, ly, lx] as row-padded LSB-first packed bits (matches readMask)."""
    u8 = (region_zyx != 0).astype(np.uint8, copy=False)
    packed = np.ascontiguousarray(np.packbits(u8, axis=2, bitorder="little"))
    return packed.tobytes(order="C")


def compute_region_packed_sha256(region_zyx: np.ndarray) -> str:
    """Compute canonical SHA-256 over the packed-lsb bytes of a 3D binary region [lz, ly, lx]."""
    return hashlib.sha256(compute_region_packed_bytes(region_zyx)).hexdigest()


def _plane_axes(plane: str) -> tuple[int, int, int]:
    if plane == "axial":
        return 2, 0, 1
    if plane == "coronal":
        return 1, 0, 2
    if plane == "sagittal":
        return 0, 1, 2
    raise AnnotationError(
        "INVALID_ARGUMENT",
        f"Unsupported slice plane '{plane}'; expected 'axial', 'coronal', or 'sagittal'.",
        details={"field": "plane"},
    )


def _validate_roi_ijk(
    roi_ijk: Any,
    nx: int,
    ny: int,
    nz: int,
    *,
    segment_id: str,
) -> tuple[int, int, int, int, int, int] | None:
    if roi_ijk is None:
        return None
    if (
        not isinstance(roi_ijk, (list, tuple))
        or len(roi_ijk) != 6
        or not all(_is_strict_int(v) for v in roi_ijk)
    ):
        msg = "roiIjk must be a 6-integer half-open tuple [x0, x1, y0, y1, z0, z1]."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "field": "roiIjk",
                "reason": "INVALID_ROI_BOUNDS",
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "INVALID_ROI_BOUNDS", msg)],
            },
        )
    rx0, rx1, ry0, ry1, rz0, rz1 = [int(v) for v in roi_ijk]
    if not (0 <= rx0 < rx1 <= nx and 0 <= ry0 < ry1 <= ny and 0 <= rz0 < rz1 <= nz):
        msg = f"roiIjk {[rx0, rx1, ry0, ry1, rz0, rz1]} is outside grid dimensions {[nx, ny, nz]}."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "INVALID_ROI_BOUNDS",
                "roiIjk": [rx0, rx1, ry0, ry1, rz0, rz1],
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "INVALID_ROI_BOUNDS", msg)],
            },
        )
    return rx0, rx1, ry0, ry1, rz0, rz1


def _point_in_polygon_2d(
    px: np.ndarray,
    py: np.ndarray,
    poly_x: np.ndarray,
    poly_y: np.ndarray,
) -> np.ndarray:
    """Vectorized exact even-odd ray-casting point-in-polygon with deterministic boundary inclusion."""
    n = poly_x.shape[0]
    inside = np.zeros(px.shape, dtype=bool)
    on_edge = np.zeros(px.shape, dtype=bool)
    eps_sq = EDGE_INCLUSION_EPSILON_MM ** 2

    for i in range(n):
        j = (i + 1) % n
        x1 = float(poly_x[i])
        y1 = float(poly_y[i])
        x2 = float(poly_x[j])
        y2 = float(poly_y[j])

        # Boundary inclusion check (distance to segment <= eps)
        dx = x2 - x1
        dy = y2 - y1
        seg_len_sq = dx * dx + dy * dy
        if seg_len_sq > 1e-24:
            t = np.clip(((px - x1) * dx + (py - y1) * dy) / seg_len_sq, 0.0, 1.0)
            cx = x1 + t * dx
            cy = y1 + t * dy
            dist_sq = (px - cx) ** 2 + (py - cy) ** 2
            on_edge |= dist_sq <= eps_sq
        else:
            on_edge |= ((px - x1) ** 2 + (py - y1) ** 2) <= eps_sq

        # Standard even-odd ray casting to +X
        cond = (y1 > py) != (y2 > py)
        if np.any(cond):
            x_intersect = x1 + (py - y1) * (x2 - x1) / (y2 - y1 if abs(dy) > 1e-24 else 1.0)
            inside ^= cond & (px < x_intersect)

    return inside | on_edge


def rasterize_closed_contour_lps(
    *,
    regular_grid: dict[str, Any],
    plane: str,
    slice_index: int,
    polygon_lps: list[list[float]],
    normal_lps: list[float],
    segment_id: str = "target",
    roi_ijk: list[int] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float, float]:
    """Validate and rasterize a closed 2D polygon on an orthogonal slice in LPS mm.

    Returns (hit_z, hit_y, hit_x, area_mm2, perimeter_mm).
    Raises AnnotationError with details.failedObjects on any invalid geometry or bounds violation.
    """
    try:
        validated_grid = validate_regular_grid(regular_grid)
    except GeometryValidationError as exc:
        raise AnnotationError(
            exc.code,
            exc.message,
            details={
                **(exc.details or {}),
                "failedObjects": [_obj_diag(segment_id, exc.code, "INVALID_GRID", exc.message)],
            },
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated_grid["dimensionsXYZ"]]
    dims = (nx, ny, nz)
    slice_axis, u_axis, v_axis = _plane_axes(plane)

    if not _is_strict_int(slice_index) or slice_index < 0 or slice_index >= dims[slice_axis]:
        msg = f"sliceIndex {slice_index} is out of bounds for {plane} plane [0, {dims[slice_axis]})."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "SLICE_OUT_OF_BOUNDS",
                "plane": plane,
                "sliceIndex": slice_index,
                "planeDepth": dims[slice_axis],
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "SLICE_OUT_OF_BOUNDS", msg)],
            },
        )

    roi_tuple = _validate_roi_ijk(roi_ijk, nx, ny, nz, segment_id=segment_id)
    roi_ranges = (
        ((roi_tuple[0], roi_tuple[1]), (roi_tuple[2], roi_tuple[3]), (roi_tuple[4], roi_tuple[5]))
        if roi_tuple is not None
        else None
    )
    if roi_ranges is not None and not (
        roi_ranges[slice_axis][0] <= slice_index < roi_ranges[slice_axis][1]
    ):
        msg = f"Contour sliceIndex {slice_index} on {plane} plane falls outside authorized roiIjk."
        raise AnnotationError(
            "PERMISSION_DENIED",
            msg,
            details={
                "reason": "STROKE_OUT_OF_ROI",
                "plane": plane,
                "sliceIndex": slice_index,
                "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
                "failedObjects": [_obj_diag(segment_id, "PERMISSION_DENIED", "STROKE_OUT_OF_ROI", msg)],
            },
        )

    v2w = np.array(validated_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(v2w[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        msg = "RegularGrid voxelToWorld affine matrix is singular."
        raise AnnotationError(
            "SPATIAL_MISMATCH",
            msg,
            details={
                "reason": "SINGULAR_AFFINE",
                "failedObjects": [_obj_diag(segment_id, "SPATIAL_MISMATCH", "SINGULAR_AFFINE", msg)],
            },
        )
    w2v = np.linalg.inv(v2w)

    # Validate normalLPS: 3 finite numbers, unit norm, aligned with slice plane normal
    if (
        not isinstance(normal_lps, (list, tuple))
        or len(normal_lps) != 3
        or not all(_is_finite_number(c) for c in normal_lps)
    ):
        msg = "normalLPS must be a 3-element finite unit vector."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "INVALID_NORMAL",
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "INVALID_NORMAL", msg)],
            },
        )
    n_in = np.array([float(normal_lps[0]), float(normal_lps[1]), float(normal_lps[2])], dtype=np.float64)
    n_in_norm = float(np.linalg.norm(n_in))
    if not math.isfinite(n_in_norm) or abs(n_in_norm - 1.0) > NORMAL_UNIT_TOLERANCE:
        msg = f"normalLPS must be a unit vector (got norm={n_in_norm:.6f})."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "NON_UNIT_NORMAL",
                "normalNorm": round(n_in_norm, 6),
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "NON_UNIT_NORMAL", msg)],
            },
        )
    n_in_unit = n_in / n_in_norm

    origin_slice = v2w[:3, 3] + float(slice_index) * v2w[:3, slice_axis]
    step_u = v2w[:3, u_axis]
    step_v = v2w[:3, v_axis]
    plane_n = np.cross(step_u, step_v)
    plane_n_norm = float(np.linalg.norm(plane_n))
    if plane_n_norm <= AFFINE_SINGULARITY_EPSILON:
        msg = "Slice plane basis vectors are degenerate."
        raise AnnotationError(
            "SPATIAL_MISMATCH",
            msg,
            details={
                "reason": "SINGULAR_SLICE_BASIS",
                "failedObjects": [_obj_diag(segment_id, "SPATIAL_MISMATCH", "SINGULAR_SLICE_BASIS", msg)],
            },
        )
    plane_n_unit = plane_n / plane_n_norm

    dot_align = abs(float(np.dot(n_in_unit, plane_n_unit)))
    if dot_align < NORMAL_ALIGNMENT_DOT_MIN:
        msg = (
            f"normalLPS does not align with {plane} slice plane normal "
            f"(|dot|={dot_align:.6f} < {NORMAL_ALIGNMENT_DOT_MIN:.6f})."
        )
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "NORMAL_PLANE_MISMATCH",
                "plane": plane,
                "dotAlignment": round(dot_align, 6),
                "expectedPlaneNormalUnit": [_norm_zero(round(float(v), 6)) for v in plane_n_unit.tolist()],
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "NORMAL_PLANE_MISMATCH", msg)],
            },
        )

    # Validate polygon vertices
    if not isinstance(polygon_lps, list) or len(polygon_lps) > MAX_POLYGON_VERTICES:
        msg = f"polygonLPS must be a list of between 3 and {MAX_POLYGON_VERTICES} 3D LPS points."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "DEGENERATE_POLYGON",
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "DEGENERATE_POLYGON", msg)],
            },
        )

    pts_list: list[list[float]] = []
    for idx, pt in enumerate(polygon_lps):
        if (
            not isinstance(pt, (list, tuple))
            or len(pt) != 3
            or not all(_is_finite_number(c) for c in pt)
        ):
            msg = f"polygonLPS[{idx}] must contain 3 finite numeric coordinates in mm."
            raise AnnotationError(
                "INVALID_ARGUMENT",
                msg,
                details={
                    "reason": "INVALID_POLYGON_VERTEX",
                    "vertexIndex": idx,
                    "failedObjects": [
                        _obj_diag(segment_id, "INVALID_ARGUMENT", "INVALID_POLYGON_VERTEX", msg)
                    ],
                },
            )
        pts_list.append([float(pt[0]), float(pt[1]), float(pt[2])])

    # Strip explicit closing vertex if caller repeated vertex 0 at the end
    if len(pts_list) >= 2:
        p0 = pts_list[0]
        pn = pts_list[-1]
        if math.sqrt((p0[0] - pn[0]) ** 2 + (p0[1] - pn[1]) ** 2 + (p0[2] - pn[2]) ** 2) <= 1e-9:
            pts_list.pop()

    if len(pts_list) < 3:
        msg = f"Closed polygon requires at least 3 distinct vertices (received {len(pts_list)})."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "TOO_FEW_VERTICES",
                "vertexCount": len(pts_list),
                "failedObjects": [_obj_diag(segment_id, "INVALID_ARGUMENT", "TOO_FEW_VERTICES", msg)],
            },
        )

    pts = np.array(pts_list, dtype=np.float64)  # (M, 3)

    # Strict coplanarity validation: perpendicular distance from slice plane <= 1e-3 mm
    rel_pts = pts - origin_slice.reshape((1, 3))
    plane_dists_mm = np.abs(rel_pts @ plane_n_unit)
    max_plane_dist_mm = float(np.max(plane_dists_mm))
    if max_plane_dist_mm > COPLANARITY_TOLERANCE_MM:
        worst_idx = int(np.argmax(plane_dists_mm))
        msg = (
            f"Polygon vertex [{worst_idx}] deviates from {plane} slice {slice_index} plane by "
            f"{max_plane_dist_mm:.6f} mm (tolerance {COPLANARITY_TOLERANCE_MM} mm)."
        )
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "NON_COPLANAR_POLYGON",
                "plane": plane,
                "sliceIndex": slice_index,
                "vertexIndex": worst_idx,
                "maxPlaneDistanceMm": round(max_plane_dist_mm, 6),
                "toleranceMm": COPLANARITY_TOLERANCE_MM,
                "failedObjects": [
                    _obj_diag(
                        segment_id,
                        "INVALID_ARGUMENT",
                        "NON_COPLANAR_POLYGON",
                        msg,
                        {"maxPlaneDistanceMm": round(max_plane_dist_mm, 6)},
                    )
                ],
            },
        )

    # Project polygon to 2D orthonormal in-plane coordinates (mm)
    b1 = step_u / float(np.linalg.norm(step_u))
    b2 = np.cross(plane_n_unit, b1)
    b2 = b2 / float(np.linalg.norm(b2))

    poly_x = rel_pts @ b1
    poly_y = rel_pts @ b2

    # Shoelace area and perimeter in physical mm
    next_x = np.roll(poly_x, -1)
    next_y = np.roll(poly_y, -1)
    signed_area = 0.5 * float(np.sum(poly_x * next_y - next_x * poly_y))
    area_mm2 = abs(signed_area)
    edge_lengths = np.hypot(next_x - poly_x, next_y - poly_y)
    perimeter_mm = float(np.sum(edge_lengths))

    if not math.isfinite(area_mm2) or area_mm2 <= MIN_POLYGON_AREA_MM2:
        msg = (
            f"Polygon is degenerate, collinear, or zero-area "
            f"(area={area_mm2:.9f} mm^2 <= {MIN_POLYGON_AREA_MM2} mm^2)."
        )
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "DEGENERATE_POLYGON",
                "areaMm2": round(area_mm2, 9),
                "minAreaMm2": MIN_POLYGON_AREA_MM2,
                "failedObjects": [
                    _obj_diag(
                        segment_id,
                        "INVALID_ARGUMENT",
                        "DEGENERATE_POLYGON",
                        msg,
                        {"areaMm2": round(area_mm2, 9)},
                    )
                ],
            },
        )

    # Check vertices against volume bounds and ROI bounds
    pts_hom = np.concatenate([pts, np.ones((pts.shape[0], 1), dtype=np.float64)], axis=1)
    q_pts = (pts_hom @ w2v.T)[:, :3]

    for axis_idx, dim_limit in enumerate(dims):
        if float(np.min(q_pts[:, axis_idx])) < -0.5 or float(np.max(q_pts[:, axis_idx])) > float(dim_limit) - 0.5:
            msg = "Polygon vertex falls outside the target segmentation volume bounds."
            raise AnnotationError(
                "INVALID_ARGUMENT",
                msg,
                details={
                    "reason": "CONTOUR_OUT_OF_VOLUME_BOUNDS",
                    "dimensionsXYZ": [nx, ny, nz],
                    "failedObjects": [
                        _obj_diag(segment_id, "INVALID_ARGUMENT", "CONTOUR_OUT_OF_VOLUME_BOUNDS", msg)
                    ],
                },
            )

    if roi_ranges is not None and roi_tuple is not None:
        for axis_idx, (r0, r1) in enumerate(roi_ranges):
            if float(np.min(q_pts[:, axis_idx])) < float(r0) - 0.5 or float(np.max(q_pts[:, axis_idx])) > float(r1) - 0.5:
                msg = "Polygon vertex falls outside authorized roiIjk bounds."
                raise AnnotationError(
                    "PERMISSION_DENIED",
                    msg,
                    details={
                        "reason": "STROKE_OUT_OF_ROI",
                        "roiIjk": list(roi_tuple),
                        "failedObjects": [
                            _obj_diag(segment_id, "PERMISSION_DENIED", "STROKE_OUT_OF_ROI", msg)
                        ],
                    },
                )

    # Candidate integer voxel grid on slice (unclamped by 1 voxel to catch boundary spillovers)
    u_min = int(math.floor(float(np.min(q_pts[:, u_axis])))) - 1
    u_max = int(math.ceil(float(np.max(q_pts[:, u_axis])))) + 1
    v_min = int(math.floor(float(np.min(q_pts[:, v_axis])))) - 1
    v_max = int(math.ceil(float(np.max(q_pts[:, v_axis])))) + 1

    cand_u_len = u_max - u_min + 1
    cand_v_len = v_max - v_min + 1
    if cand_u_len * cand_v_len > MAX_CONTOUR_CANDIDATE_PIXELS:
        msg = "Contour bounding region exceeds maximum candidate voxel limit."
        raise AnnotationError(
            "LIMIT_EXCEEDED",
            msg,
            details={
                "reason": "CONTOUR_FOOTPRINT_LIMIT_EXCEEDED",
                "candidatePixels": cand_u_len * cand_v_len,
                "maxCandidatePixels": MAX_CONTOUR_CANDIDATE_PIXELS,
                "failedObjects": [
                    _obj_diag(segment_id, "LIMIT_EXCEEDED", "CONTOUR_FOOTPRINT_LIMIT_EXCEEDED", msg)
                ],
            },
        )

    u_coords = np.arange(u_min, u_max + 1, dtype=np.int64)
    v_coords = np.arange(v_min, v_max + 1, dtype=np.int64)
    vv, uu = np.meshgrid(v_coords, u_coords, indexing="ij")

    # Project candidate voxel centers onto 2D orthonormal slice basis (exact mm)
    rel_world = (
        uu[:, :, np.newaxis].astype(np.float64) * step_u.reshape((1, 1, 3))
        + vv[:, :, np.newaxis].astype(np.float64) * step_v.reshape((1, 1, 3))
    )
    cand_px = np.einsum("ijk,k->ij", rel_world, b1)
    cand_py = np.einsum("ijk,k->ij", rel_world, b2)

    hit_mask = _point_in_polygon_2d(cand_px, cand_py, poly_x, poly_y)
    hit_v_idx, hit_u_idx = np.nonzero(hit_mask)

    if hit_v_idx.size == 0:
        empty = np.empty(0, dtype=np.int64)
        return empty, empty, empty, area_mm2, perimeter_mm

    hit_u = u_coords[hit_u_idx]
    hit_v = v_coords[hit_v_idx]
    hit_axes: list[np.ndarray] = [np.empty(0, dtype=np.int64)] * 3
    hit_axes[u_axis] = hit_u
    hit_axes[v_axis] = hit_v
    hit_axes[slice_axis] = np.full(hit_u.shape, int(slice_index), dtype=np.int64)
    hit_x, hit_y, hit_z = hit_axes[0], hit_axes[1], hit_axes[2]

    # Reject any rasterized voxel outside volume bounds
    oob_vol = (
        (hit_x < 0)
        | (hit_x >= nx)
        | (hit_y < 0)
        | (hit_y >= ny)
        | (hit_z < 0)
        | (hit_z >= nz)
    )
    if np.any(oob_vol):
        oob_count = int(np.count_nonzero(oob_vol))
        msg = f"Contour extends outside target segmentation volume bounds ({oob_count} voxel(s))."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "reason": "CONTOUR_OUT_OF_VOLUME_BOUNDS",
                "outOfBoundsVoxelCount": oob_count,
                "dimensionsXYZ": [nx, ny, nz],
                "failedObjects": [
                    _obj_diag(segment_id, "INVALID_ARGUMENT", "CONTOUR_OUT_OF_VOLUME_BOUNDS", msg)
                ],
            },
        )

    # Reject any rasterized voxel outside authorized roiIjk
    if roi_ranges is not None and roi_tuple is not None:
        (rx0, rx1), (ry0, ry1), (rz0, rz1) = roi_ranges
        oob_roi = (
            (hit_x < rx0)
            | (hit_x >= rx1)
            | (hit_y < ry0)
            | (hit_y >= ry1)
            | (hit_z < rz0)
            | (hit_z >= rz1)
        )
        if np.any(oob_roi):
            oob_roi_count = int(np.count_nonzero(oob_roi))
            msg = f"Contour extends outside authorized roiIjk ({oob_roi_count} voxel(s) outside ROI)."
            raise AnnotationError(
                "PERMISSION_DENIED",
                msg,
                details={
                    "reason": "STROKE_OUT_OF_ROI",
                    "outOfRoiVoxelCount": oob_roi_count,
                    "roiIjk": list(roi_tuple),
                    "failedObjects": [
                        _obj_diag(segment_id, "PERMISSION_DENIED", "STROKE_OUT_OF_ROI", msg)
                    ],
                },
            )

    return hit_z, hit_y, hit_x, area_mm2, perimeter_mm


def _extract_segment_baseline(
    seg: dict[str, Any],
    *,
    nx: int,
    ny: int,
    nz: int,
    canonical_grid: dict[str, Any],
    allowed_root: str | pathlib.Path | None,
    allowed_input_root: str | pathlib.Path | None,
) -> tuple[np.ndarray, list[str], str, str]:
    mask = _decode_segment_full_mask(
        seg["checkpointIndex"],
        seg.get("checkpointPayloadPath"),
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
    )
    raw_digests = list(seg.get("sliceDigestsSha256") or [])
    if len(raw_digests) == nz:
        slice_digests = [str(d) for d in raw_digests]
        logical_sha = _logical_mask_sha256_from_slice_digests(nx, ny, nz, slice_digests)
    else:
        slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask)
    obj_digest = compute_object_digest_sha256(
        regular_grid=canonical_grid,
        segment_id=str(seg["segmentId"]),
        segment_number=int(seg["segmentNumber"]),
        label=str(seg["label"]),
        category=seg.get("segmentedPropertyCategory"),
        prop_type=seg.get("segmentedPropertyType"),
        slice_digests=slice_digests,
    )
    return mask, slice_digests, logical_sha, obj_digest


def _finalize_multi_segment_updates(
    *,
    canonical_grid: dict[str, Any],
    voxel_volume_mm3: float,
    nx: int,
    ny: int,
    nz: int,
    loaded_segments: dict[str, dict[str, Any]],
    before_masks: dict[str, np.ndarray],
    after_masks: dict[str, np.ndarray],
    before_slice_digests_by_id: dict[str, list[str]],
    before_logical_by_id: dict[str, str],
    before_obj_digest_by_id: dict[str, str],
    roles_by_id: dict[str, str],
    ops_by_id: dict[str, str],
    ordered_candidate_ids: list[str],
    other_segments: list[dict[str, Any]],
    existing_overlap_summary: list[dict[str, Any]],
    resolved_output_dir: pathlib.Path,
    allowed_root: str | pathlib.Path | None,
    allowed_input_root: str | pathlib.Path | None,
    roi_tuple: tuple[int, int, int, int, int, int] | None,
    roi_polygon: dict[str, Any] | None = None,
    authorized_segment_ids: set[str] | None,
    enforce_mutex_group_ids: list[str] | None,
) -> dict[str, Any]:
    """Validate authorization/ROI/mutex invariants atomically, then emit per-object patches & checkpoints."""
    # Step A: Atomic pre-commit checks across ALL candidate modified segments (zero disk writes yet!)
    xor_by_id: dict[str, np.ndarray] = {}
    changed_ids: list[str] = []
    auth_failures: list[dict[str, Any]] = []
    roi_failures: list[dict[str, Any]] = []

    for seg_id in ordered_candidate_ids:
        xor_mask = np.bitwise_xor(before_masks[seg_id], after_masks[seg_id])
        xor_by_id[seg_id] = xor_mask
        has_change = bool(np.any(xor_mask))
        if has_change:
            changed_ids.append(seg_id)

        if authorized_segment_ids is not None and seg_id not in authorized_segment_ids:
            if has_change or roles_by_id.get(seg_id) in ("primary", "patch-target", "inverse-target"):
                reason = (
                    "UNAUTHORIZED_NEIGHBOR_SEGMENT"
                    if roles_by_id.get(seg_id) == "mutex-linked"
                    else "SEGMENT_NOT_AUTHORIZED"
                )
                auth_failures.append(
                    _obj_diag(
                        seg_id,
                        "PERMISSION_DENIED",
                        reason,
                        f"Segment '{seg_id}' cannot be modified because it is not in authorizedSegmentIds.",
                    )
                )

        if has_change and (roi_tuple is not None or roi_polygon is not None):
            cz, cy, cx = np.nonzero(xor_mask)
            if roi_tuple is not None:
                rx0, rx1, ry0, ry1, rz0, rz1 = roi_tuple
                oob = (
                    (cx < rx0)
                    | (cx >= rx1)
                    | (cy < ry0)
                    | (cy >= ry1)
                    | (cz < rz0)
                    | (cz >= rz1)
                )
                if np.any(oob):
                    oob_cnt = int(np.count_nonzero(oob))
                    roi_failures.append(
                        _obj_diag(
                            seg_id,
                            "PERMISSION_DENIED",
                            "STROKE_OUT_OF_ROI",
                            f"Mutation on segment '{seg_id}' affects {oob_cnt} voxel(s) outside authorized roiIjk.",
                            {"outOfRoiVoxelCount": oob_cnt},
                        )
                    )
            if roi_polygon is not None:
                v2w_mat = np.array(canonical_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
                oob_poly_cnt = count_voxels_outside_roi_polygon(
                    v2w=v2w_mat,
                    cx=cx,
                    cy=cy,
                    cz=cz,
                    roi_polygon=roi_polygon,
                )
                if oob_poly_cnt > 0:
                    roi_failures.append(
                        _obj_diag(
                            seg_id,
                            "PERMISSION_DENIED",
                            "STROKE_OUT_OF_ROI",
                            f"Mutation on segment '{seg_id}' affects {oob_poly_cnt} voxel(s) outside authorized roiPolygon.",
                            {"outOfRoiVoxelCount": oob_poly_cnt, "roiConstraint": "polygon"},
                        )
                    )

    if auth_failures:
        raise AnnotationError(
            "PERMISSION_DENIED",
            "Atomic rejection: one or more affected segments are not authorized for edit.",
            details={
                "reason": auth_failures[0]["reason"],
                "failedObjects": auth_failures,
            },
            suggestions=["Ensure all target and mutually-exclusive neighbor segments are authorized."],
        )

    if roi_failures:
        raise AnnotationError(
            "PERMISSION_DENIED",
            "Atomic rejection: affected voxels extend outside authorized roiIjk.",
            details={
                "reason": "STROKE_OUT_OF_ROI",
                "roiIjk": list(roi_tuple) if roi_tuple is not None else None,
                "failedObjects": roi_failures,
            },
            suggestions=["Keep all affected voxels strictly inside authorized roiIjk."],
        )

    # Verify mutually-exclusive pairwise disjointness invariant before writing
    if enforce_mutex_group_ids and len(enforce_mutex_group_ids) >= 2:
        for i in range(len(enforce_mutex_group_ids)):
            for j in range(i + 1, len(enforce_mutex_group_ids)):
                sa = enforce_mutex_group_ids[i]
                sb = enforce_mutex_group_ids[j]
                if sa in after_masks and sb in after_masks:
                    ov = int(np.count_nonzero((after_masks[sa] > 0) & (after_masks[sb] > 0)))
                    if ov != 0:
                        raise AnnotationError(
                            "INTERNAL_ERROR",
                            f"Mutually-exclusive invariant violated between '{sa}' and '{sb}' ({ov} overlapping voxels).",
                            details={
                                "reason": "MUTEX_INVARIANT_VIOLATED",
                                "failedObjects": [
                                    _obj_diag(
                                        sa,
                                        "INTERNAL_ERROR",
                                        "MUTEX_INVARIANT_VIOLATED",
                                        f"Non-zero overlap ({ov}) with '{sb}'.",
                                    ),
                                    _obj_diag(
                                        sb,
                                        "INTERNAL_ERROR",
                                        "MUTEX_INVARIANT_VIOLATED",
                                        f"Non-zero overlap ({ov}) with '{sa}'.",
                                    ),
                                ],
                            },
                        )

    # Step B: Emit per-object patch & checkpoint artifacts (only for changed segments!)
    segment_updates: list[dict[str, Any]] = []
    all_recomputed_slices: set[int] = set()
    updated_meta_by_id: dict[str, dict[str, Any]] = {}

    if changed_ids:
        resolved_output_dir.mkdir(parents=True, exist_ok=True)

    for seg_id in ordered_candidate_ids:
        seg = loaded_segments[seg_id]
        seg_num = int(seg["segmentNumber"])
        seg_label = str(seg["label"])
        before_mask = before_masks[seg_id]
        after_mask = after_masks[seg_id]
        xor_mask = xor_by_id[seg_id]
        before_slice_digests = before_slice_digests_by_id[seg_id]
        before_logical_sha = before_logical_by_id[seg_id]
        before_obj_digest = before_obj_digest_by_id[seg_id]

        voxel_count_before = int(np.count_nonzero(before_mask))
        added_voxels = int(np.count_nonzero((before_mask == 0) & (after_mask == 1)))
        removed_voxels = int(np.count_nonzero((before_mask == 1) & (after_mask == 0)))
        net_delta = added_voxels - removed_voxels
        voxel_count_after = voxel_count_before + net_delta
        actual_after_count = int(np.count_nonzero(after_mask))
        if actual_after_count != voxel_count_after:
            raise AnnotationError(
                "INTERNAL_ERROR",
                f"Voxel count reconciliation failed for '{seg_id}'.",
            )

        vol_mm3_after = voxel_count_after * voxel_volume_mm3
        vol_ml_after = vol_mm3_after / 1000.0
        role = roles_by_id.get(seg_id, "primary")
        op_label = ops_by_id.get(seg_id, "edit")

        if added_voxels == 0 and removed_voxels == 0:
            updated_meta_by_id[seg_id] = {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "voxelCount": voxel_count_before,
                "logicalMaskSha256": before_logical_sha,
                "objectDigestSha256": before_obj_digest,
                "changed": False,
                "changedSlices": [],
            }
            # Include unchanged primary/patch-target in updates only when overall no-op or explicitly targeted
            if role in ("primary", "patch-target", "inverse-target"):
                non_empty_slices = [
                    int(z) for z in np.flatnonzero(np.any(before_mask, axis=(1, 2))).tolist()
                ]
                segment_updates.append(
                    {
                        "segmentId": seg_id,
                        "segmentNumber": seg_num,
                        "label": seg_label,
                        "role": role,
                        "operation": op_label,
                        "changed": False,
                        "addedVoxels": 0,
                        "removedVoxels": 0,
                        "netDeltaVoxels": 0,
                        "voxelCountBefore": voxel_count_before,
                        "voxelCountAfter": voxel_count_before,
                        "volumeMm3After": _norm_zero(round(vol_mm3_after, 6)),
                        "volumeMlAfter": _norm_zero(round(vol_ml_after, 6)),
                        "patchBboxIjk": None,
                        "beforeDigestSha256": before_logical_sha,
                        "afterDigestSha256": before_logical_sha,
                        "beforeRegionDigestSha256": None,
                        "afterRegionDigestSha256": None,
                        "beforeObjectDigestSha256": before_obj_digest,
                        "afterObjectDigestSha256": before_obj_digest,
                        "changedSlices": [],
                        "recomputedSlices": [],
                        "encoding": "rle-xor",
                        "patchByteLength": 0,
                        "rleXorByteLength": 0,
                        "bitmapXorByteLength": 0,
                        "stagedPatchFileName": None,
                        "patchFileSha256": None,
                        "updatedSegment": {
                            "bboxIjk": seg["checkpointIndex"].get("bboxXYZ"),
                            "nonEmptySlices": non_empty_slices,
                            "nonEmptySliceCount": len(non_empty_slices),
                            "sliceDigestsSha256": before_slice_digests,
                            "logicalMaskSha256": before_logical_sha,
                            "objectDigestSha256": before_obj_digest,
                            "checkpointIndex": seg["checkpointIndex"],
                            "stagedCheckpointFileName": None,
                            "checkpointFileSha256": None,
                            "checkpointFileByteLength": 0,
                        },
                    }
                )
            continue

        # Changed segment: incremental slice digests, optimal XOR patch, D05 checkpoint
        changed_slices = [
            int(z) for z in np.flatnonzero(np.any(xor_mask, axis=(1, 2))).tolist()
        ]
        all_recomputed_slices.update(changed_slices)
        after_slice_digests = list(before_slice_digests)
        for z in changed_slices:
            after_slice_digests[z] = compute_canonical_slice_digest(after_mask[z])

        after_logical_sha = _logical_mask_sha256_from_slice_digests(
            nx, ny, nz, after_slice_digests
        )
        after_obj_digest = compute_object_digest_sha256(
            regular_grid=canonical_grid,
            segment_id=seg_id,
            segment_number=seg_num,
            label=seg_label,
            category=seg.get("segmentedPropertyCategory"),
            prop_type=seg.get("segmentedPropertyType"),
            slice_digests=after_slice_digests,
        )

        # Tight XOR patch bbox
        z_occ = np.flatnonzero(xor_mask.any(axis=(1, 2)))
        pz0, pz1 = int(z_occ[0]), int(z_occ[-1]) + 1
        z_slab = xor_mask[pz0:pz1]
        y_occ = np.flatnonzero(z_slab.any(axis=(0, 2)))
        py0, py1 = int(y_occ[0]), int(y_occ[-1]) + 1
        zy_slab = z_slab[:, py0:py1, :]
        x_occ = np.flatnonzero(zy_slab.any(axis=(0, 1)))
        px0, px1 = int(x_occ[0]), int(x_occ[-1]) + 1
        patch_bbox_ijk = [px0, px1, py0, py1, pz0, pz1]

        before_region_sha = compute_region_packed_sha256(before_mask[pz0:pz1, py0:py1, px0:px1])
        after_region_sha = compute_region_packed_sha256(after_mask[pz0:pz1, py0:py1, px0:px1])

        xor_crop = np.ascontiguousarray(xor_mask[pz0:pz1, py0:py1, px0:px1])
        encoding, patch_bytes, rle_len, bitmap_len = encode_optimal_xor_patch(xor_crop)
        staged_patch_name = f"patch_{seg_num}.xor.bin"
        patch_sha = _atomic_write_bytes(resolved_output_dir / staged_patch_name, patch_bytes)

        try:
            after_ckpt_manifest, after_ckpt_bytes = encode_mask_checkpoint(
                after_mask,
                reference_grid=canonical_grid,
                segment_number=seg_num,
                segment_label=seg_label,
                codec=DEFAULT_MASK_CODEC,
                compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
                chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
                precomputed_logical_mask_sha256=after_logical_sha,
            )
        except MaskCodecError as exc:
            raise AnnotationError(
                exc.code,
                exc.message,
                details=exc.details,
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

        staged_ckpt_name: str | None = None
        ckpt_sha: str | None = None
        ckpt_byte_len = 0
        if not after_ckpt_manifest["empty"]:
            staged_ckpt_name = f"checkpoint_seg_{seg_num}.d05.bin"
            ckpt_sha = _atomic_write_bytes(
                resolved_output_dir / staged_ckpt_name,
                after_ckpt_bytes,
            )
            ckpt_byte_len = len(after_ckpt_bytes)

        non_empty_slices_after = [
            int(z) for z in np.flatnonzero(np.any(after_mask, axis=(1, 2))).tolist()
        ]

        updated_meta_by_id[seg_id] = {
            "segmentId": seg_id,
            "segmentNumber": seg_num,
            "label": seg_label,
            "voxelCount": voxel_count_after,
            "logicalMaskSha256": after_logical_sha,
            "objectDigestSha256": after_obj_digest,
            "changed": True,
            "changedSlices": changed_slices,
        }

        segment_updates.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "role": role,
                "operation": op_label,
                "changed": True,
                "addedVoxels": added_voxels,
                "removedVoxels": removed_voxels,
                "netDeltaVoxels": net_delta,
                "voxelCountBefore": voxel_count_before,
                "voxelCountAfter": voxel_count_after,
                "volumeMm3After": _norm_zero(round(vol_mm3_after, 6)),
                "volumeMlAfter": _norm_zero(round(vol_ml_after, 6)),
                "patchBboxIjk": patch_bbox_ijk,
                "beforeDigestSha256": before_logical_sha,
                "afterDigestSha256": after_logical_sha,
                "beforeRegionDigestSha256": before_region_sha,
                "afterRegionDigestSha256": after_region_sha,
                "beforeObjectDigestSha256": before_obj_digest,
                "afterObjectDigestSha256": after_obj_digest,
                "changedSlices": changed_slices,
                "recomputedSlices": list(changed_slices),
                "encoding": encoding,
                "patchByteLength": len(patch_bytes),
                "rleXorByteLength": rle_len,
                "bitmapXorByteLength": bitmap_len,
                "stagedPatchFileName": staged_patch_name,
                "patchFileSha256": patch_sha,
                "updatedSegment": {
                    "bboxIjk": after_ckpt_manifest["bboxXYZ"],
                    "nonEmptySlices": non_empty_slices_after,
                    "nonEmptySliceCount": len(non_empty_slices_after),
                    "sliceDigestsSha256": after_slice_digests,
                    "logicalMaskSha256": after_logical_sha,
                    "objectDigestSha256": after_obj_digest,
                    "checkpointIndex": after_ckpt_manifest,
                    "stagedCheckpointFileName": staged_ckpt_name,
                    "checkpointFileSha256": ckpt_sha,
                    "checkpointFileByteLength": ckpt_byte_len,
                },
            }
        )

    # Step C: Incrementally update pairwise overlap summary across ALL segments
    existing_ov_by_pair: dict[tuple[int, int], dict[str, Any]] = {}
    for entry in existing_overlap_summary:
        nums = entry.get("segmentNumbers")
        if isinstance(nums, (list, tuple)) and len(nums) == 2:
            a, b = int(nums[0]), int(nums[1])
            existing_ov_by_pair[(min(a, b), max(a, b))] = entry

    all_seg_meta: list[dict[str, Any]] = []
    for seg_id, meta in updated_meta_by_id.items():
        all_seg_meta.append({**meta, "isLoaded": True})
    for s in other_segments:
        sid = str(s["segmentId"])
        if sid in updated_meta_by_id:
            continue
        all_seg_meta.append(
            {
                "segmentId": sid,
                "segmentNumber": int(s["segmentNumber"]),
                "label": str(s["label"]),
                "voxelCount": int(s["voxelCount"]),
                "logicalMaskSha256": str(s["logicalMaskSha256"]),
                "objectDigestSha256": str(s["objectDigestSha256"]),
                "checkpointIndex": s["checkpointIndex"],
                "checkpointPayloadPath": s.get("checkpointPayloadPath"),
                "changed": False,
                "changedSlices": [],
                "isLoaded": False,
            }
        )
    all_seg_meta.sort(key=lambda item: int(item["segmentNumber"]))

    updated_overlaps: list[dict[str, Any]] = []
    if not changed_ids:
        updated_overlaps = existing_overlap_summary
    else:
        selective_cache: dict[tuple[str, tuple[int, ...]], dict[int, np.ndarray]] = {}
        for i, seg_a in enumerate(all_seg_meta):
            for seg_b in all_seg_meta[i + 1 :]:
                na, nb = int(seg_a["segmentNumber"]), int(seg_b["segmentNumber"])
                pair_key = (na, nb)
                if not seg_a["changed"] and not seg_b["changed"]:
                    prev = existing_ov_by_pair.get(pair_key)
                    if prev is not None:
                        updated_overlaps.append(prev)
                    else:
                        updated_overlaps.append(
                            {
                                "segmentIds": [seg_a["segmentId"], seg_b["segmentId"]],
                                "segmentNumbers": [na, nb],
                                "segmentLabels": [seg_a["label"], seg_b["label"]],
                                "overlapVoxelCount": 0,
                                "overlapVolumeMm3": 0.0,
                                "overlapVolumeMl": 0.0,
                                "relation": "disjoint",
                            }
                        )
                    continue

                sid_a = seg_a["segmentId"]
                sid_b = seg_b["segmentId"]
                if seg_a["isLoaded"] and seg_b["isLoaded"]:
                    ov_count = int(np.count_nonzero((after_masks[sid_a] > 0) & (after_masks[sid_b] > 0)))
                else:
                    loaded_seg = seg_a if seg_a["isLoaded"] else seg_b
                    unloaded_seg = seg_b if seg_a["isLoaded"] else seg_a
                    l_id = loaded_seg["segmentId"]
                    u_id = unloaded_seg["segmentId"]
                    c_slices = list(loaded_seg["changedSlices"])
                    prev = existing_ov_by_pair.get(pair_key)
                    if prev is not None:
                        prev_ov = int(prev["overlapVoxelCount"])
                        cache_key = (u_id, tuple(c_slices))
                        if cache_key not in selective_cache:
                            selective_cache[cache_key] = _read_segment_slices_selective(
                                unloaded_seg["checkpointIndex"],
                                unloaded_seg["checkpointPayloadPath"],
                                c_slices,
                                allowed_root=allowed_root,
                                allowed_input_root=allowed_input_root,
                            )
                        other_slices = selective_cache[cache_key]
                        delta_ov = 0
                        for z in c_slices:
                            other_plane = other_slices.get(z)
                            if other_plane is None:
                                continue
                            ov_before_z = int(np.count_nonzero((before_masks[l_id][z] > 0) & (other_plane > 0)))
                            ov_after_z = int(np.count_nonzero((after_masks[l_id][z] > 0) & (other_plane > 0)))
                            delta_ov += ov_after_z - ov_before_z
                        ov_count = prev_ov + delta_ov
                    else:
                        other_full = _decode_segment_full_mask(
                            unloaded_seg["checkpointIndex"],
                            unloaded_seg["checkpointPayloadPath"],
                            allowed_root=allowed_root,
                            allowed_input_root=allowed_input_root,
                        )
                        ov_count = int(np.count_nonzero((after_masks[l_id] > 0) & (other_full > 0)))

                ov_mm3 = ov_count * voxel_volume_mm3
                ov_ml = ov_mm3 / 1000.0
                relation = _classify_overlap_relation(
                    ov_count,
                    int(seg_a["voxelCount"]),
                    int(seg_b["voxelCount"]),
                )
                updated_overlaps.append(
                    {
                        "segmentIds": [sid_a, sid_b],
                        "segmentNumbers": [na, nb],
                        "segmentLabels": [seg_a["label"], seg_b["label"]],
                        "overlapVoxelCount": ov_count,
                        "overlapVolumeMm3": _norm_zero(round(ov_mm3, 6)),
                        "overlapVolumeMl": _norm_zero(round(ov_ml, 6)),
                        "relation": relation,
                    }
                )

    content_digest = compute_collection_content_digest_sha256(
        regular_grid=canonical_grid,
        segments=all_seg_meta,
    )
    seg_logical_digest = _compute_segmentation_logical_digest(
        canonical_grid, all_seg_meta
    )

    return {
        "changed": len(changed_ids) > 0,
        "noChange": len(changed_ids) == 0,
        "affectedSegmentIds": changed_ids,
        "segmentUpdates": segment_updates,
        "recomputedSlices": sorted(all_recomputed_slices),
        "overlapSummary": updated_overlaps,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": seg_logical_digest,
    }


# --- Main Worker Operation: annotation.applyContour ---


def apply_contour_operation(
    *,
    regular_grid: dict[str, Any],
    target_segment: dict[str, Any],
    mutex_segments: list[dict[str, Any]],
    other_segments: list[dict[str, Any]],
    existing_overlap_summary: list[dict[str, Any]],
    contour: dict[str, Any],
    output_dir: str | pathlib.Path,
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Deterministically apply a closed vector contour (fill/erase/scissors) with optional atomic mutex partition."""
    output_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_output_root is not None:
        output_extra.append(("allowedOutputRoot", allowed_output_root))
    resolved_output_dir = _resolve_authorized_path(
        output_dir,
        allowed_root=allowed_root,
        label="outputDir",
        extra_roots=output_extra or None,
    )

    try:
        validated_grid = validate_regular_grid(regular_grid)
    except GeometryValidationError as exc:
        raise AnnotationError(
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
        raise AnnotationError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE"},
        )
    voxel_volume_mm3 = abs(det)
    canonical_grid = {
        **regular_grid,
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in validated_grid["voxelToWorld"]],
    }

    seg_id = str(target_segment["segmentId"])
    command_id = str(contour.get("commandId") or "cmd").strip()
    action = str(contour.get("action") or "")
    if action not in VALID_CONTOUR_ACTIONS:
        msg = f"Unsupported contour action '{action}'."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "field": "action",
                "failedObjects": [_obj_diag(seg_id, "INVALID_ARGUMENT", "INVALID_ACTION", msg)],
            },
        )

    partition_mode = str(contour.get("partitionMode") or "allow-overlap")
    if partition_mode not in VALID_PARTITION_MODES:
        msg = f"Unsupported partitionMode '{partition_mode}'."
        raise AnnotationError(
            "INVALID_ARGUMENT",
            msg,
            details={
                "field": "partitionMode",
                "failedObjects": [_obj_diag(seg_id, "INVALID_ARGUMENT", "INVALID_PARTITION_MODE", msg)],
            },
        )

    plane = str(contour.get("plane") or "")
    slice_index = contour.get("sliceIndex")
    polygon_lps = contour.get("polygonLPS")
    normal_lps = contour.get("normalLPS")
    roi_ijk = contour.get("roiIjk")
    roi_polygon = contour.get("roiPolygon")
    raw_auth_ids = contour.get("authorizedSegmentIds")
    authorized_ids: set[str] | None = (
        {str(s) for s in raw_auth_ids} if isinstance(raw_auth_ids, list) else None
    )

    # Step 1: Validate & rasterize closed polygon strictly before loading/mutating masks
    hit_z, hit_y, hit_x, area_mm2, perimeter_mm = rasterize_closed_contour_lps(
        regular_grid=canonical_grid,
        plane=plane,
        slice_index=slice_index,
        polygon_lps=polygon_lps,
        normal_lps=normal_lps,
        segment_id=seg_id,
        roi_ijk=roi_ijk,
    )
    roi_tuple = _validate_roi_ijk(roi_ijk, nx, ny, nz, segment_id=seg_id)

    # Step 2: Decode target segment and (if mutex) mutex neighbor segments
    loaded_segments: dict[str, dict[str, Any]] = {seg_id: target_segment}
    before_masks: dict[str, np.ndarray] = {}
    after_masks: dict[str, np.ndarray] = {}
    before_slice_digests_by_id: dict[str, list[str]] = {}
    before_logical_by_id: dict[str, str] = {}
    before_obj_digest_by_id: dict[str, str] = {}
    roles_by_id: dict[str, str] = {seg_id: "primary"}
    ops_by_id: dict[str, str] = {seg_id: f"contour-{action}"}
    ordered_ids: list[str] = [seg_id]

    t_mask, t_digests, t_logical, t_obj = _extract_segment_baseline(
        target_segment,
        nx=nx,
        ny=ny,
        nz=nz,
        canonical_grid=canonical_grid,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
    )
    before_masks[seg_id] = t_mask
    before_slice_digests_by_id[seg_id] = t_digests
    before_logical_by_id[seg_id] = t_logical
    before_obj_digest_by_id[seg_id] = t_obj

    # Compute candidate after_mask for primary segment
    t_after = t_mask.copy()
    if action == "fill":
        if hit_z.size > 0:
            t_after[hit_z, hit_y, hit_x] = 1
    elif action in ("erase", "scissors-cut-inside"):
        if hit_z.size > 0:
            t_after[hit_z, hit_y, hit_x] = 0
    elif action == "scissors-keep-inside":
        slice_axis, _, _ = _plane_axes(plane)
        inside_slice = np.zeros_like(t_after, dtype=bool)
        if hit_z.size > 0:
            inside_slice[hit_z, hit_y, hit_x] = True
        if slice_axis == 2:
            t_after[slice_index, :, :] = np.where(
                inside_slice[slice_index, :, :],
                t_mask[slice_index, :, :],
                0,
            )
        elif slice_axis == 1:
            t_after[:, slice_index, :] = np.where(
                inside_slice[:, slice_index, :],
                t_mask[:, slice_index, :],
                0,
            )
        else:
            t_after[:, :, slice_index] = np.where(
                inside_slice[:, :, slice_index],
                t_mask[:, :, slice_index],
                0,
            )
    after_masks[seg_id] = t_after

    # Step 3: If mutually-exclusive partition mode and fill adds/asserts voxels, subtract from mutex neighbors
    mutex_group_ids: list[str] | None = None
    if partition_mode == "mutually-exclusive":
        mutex_group_ids = [seg_id]
        newly_added = (t_mask == 0) & (t_after == 1)
        subtract_mask = (t_after == 1) if action == "fill" else newly_added
        for m_seg in mutex_segments:
            m_id = str(m_seg["segmentId"])
            if m_id == seg_id:
                continue
            loaded_segments[m_id] = m_seg
            ordered_ids.append(m_id)
            mutex_group_ids.append(m_id)
            roles_by_id[m_id] = "mutex-linked"
            ops_by_id[m_id] = "mutex-subtract"
            m_mask, m_digests, m_logical, m_obj = _extract_segment_baseline(
                m_seg,
                nx=nx,
                ny=ny,
                nz=nz,
                canonical_grid=canonical_grid,
                allowed_root=allowed_root,
                allowed_input_root=allowed_input_root,
            )
            before_masks[m_id] = m_mask
            before_slice_digests_by_id[m_id] = m_digests
            before_logical_by_id[m_id] = m_logical
            before_obj_digest_by_id[m_id] = m_obj
            m_after = m_mask.copy()
            m_after[subtract_mask] = 0
            after_masks[m_id] = m_after

    # Step 4: Finalize atomically across all affected segments
    finalized = _finalize_multi_segment_updates(
        canonical_grid=canonical_grid,
        voxel_volume_mm3=voxel_volume_mm3,
        nx=nx,
        ny=ny,
        nz=nz,
        loaded_segments=loaded_segments,
        before_masks=before_masks,
        after_masks=after_masks,
        before_slice_digests_by_id=before_slice_digests_by_id,
        before_logical_by_id=before_logical_by_id,
        before_obj_digest_by_id=before_obj_digest_by_id,
        roles_by_id=roles_by_id,
        ops_by_id=ops_by_id,
        ordered_candidate_ids=ordered_ids,
        other_segments=other_segments,
        existing_overlap_summary=existing_overlap_summary,
        resolved_output_dir=resolved_output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        roi_tuple=roi_tuple,
        roi_polygon=roi_polygon,
        authorized_segment_ids=authorized_ids,
        enforce_mutex_group_ids=mutex_group_ids if action == "fill" else None,
    )

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] annotation.applyContour cmd={command_id} seg={seg_id} "
            f"action={action} mode={partition_mode} affected={finalized['affectedSegmentIds']}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "areaMm2": _norm_zero(round(area_mm2, 6)),
        "perimeterMm": _norm_zero(round(perimeter_mm, 6)),
        **finalized,
    }


# --- Local Binary Patch Decode & Pre-Value Verification ---


def _decode_incoming_patch_bytes(
    *,
    raw_bytes: bytes,
    declared_encoding: str,
    local_dims_xyz: tuple[int, int, int],
    segment_id: str,
    is_inline: bool = True,
) -> np.ndarray:
    lx, ly, lz = local_dims_xyz
    if len(raw_bytes) >= 5 and raw_bytes[:4] == XOR_PATCH_MAGIC:
        try:
            actual_enc, xor_crop = decode_xor_patch(raw_bytes, local_dims_xyz)
        except AnnotationError as exc:
            err_code = "INVALID_ARGUMENT" if is_inline else exc.code
            raise AnnotationError(
                err_code,
                exc.message,
                details={
                    "reason": "INVALID_PATCH_PAYLOAD",
                    "failedObjects": [
                        _obj_diag(segment_id, err_code, "INVALID_PATCH_PAYLOAD", exc.message)
                    ],
                },
            ) from exc
        if actual_enc != declared_encoding:
            msg = (
                f"Patch encoding mismatch for segment '{segment_id}': "
                f"declared '{declared_encoding}', header encodes '{actual_enc}'."
            )
            raise AnnotationError(
                "INVALID_ARGUMENT",
                msg,
                details={
                    "reason": "PATCH_ENCODING_MISMATCH",
                    "failedObjects": [
                        _obj_diag(segment_id, "INVALID_ARGUMENT", "PATCH_ENCODING_MISMATCH", msg)
                    ],
                },
            )
        return xor_crop

    if declared_encoding == "bitmap-xor":
        row_stride = math.ceil(lx / 8)
        expected_len = lz * ly * row_stride
        if len(raw_bytes) != expected_len:
            msg = (
                f"Raw bitmap-xor patch length {len(raw_bytes)} does not match expected "
                f"{expected_len} bytes for bbox dimensions {[lx, ly, lz]}."
            )
            raise AnnotationError(
                "INVALID_ARGUMENT",
                msg,
                details={
                    "reason": "PATCH_PAYLOAD_SIZE_MISMATCH",
                    "failedObjects": [
                        _obj_diag(segment_id, "INVALID_ARGUMENT", "PATCH_PAYLOAD_SIZE_MISMATCH", msg)
                    ],
                },
            )
        packed = np.frombuffer(raw_bytes, dtype=np.uint8).reshape((lz, ly, row_stride))
        return np.ascontiguousarray(np.unpackbits(packed, axis=2, count=lx, bitorder="little"))

    err_code = "INVALID_ARGUMENT" if is_inline else "CORRUPT_ASSET"
    msg = f"Invalid MXP1 {declared_encoding} patch payload for segment '{segment_id}'."
    raise AnnotationError(
        err_code,
        msg,
        details={
            "reason": "INVALID_PATCH_PAYLOAD",
            "failedObjects": [_obj_diag(segment_id, err_code, "INVALID_PATCH_PAYLOAD", msg)],
        },
    )


def apply_patch_operation(
    *,
    regular_grid: dict[str, Any],
    target_segments: list[dict[str, Any]],
    mutex_segments: list[dict[str, Any]],
    other_segments: list[dict[str, Any]],
    existing_overlap_summary: list[dict[str, Any]],
    patch_request: dict[str, Any],
    output_dir: str | pathlib.Path,
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Apply one or more local binary XOR patches atomically with strict pre-value verification."""
    output_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_output_root is not None:
        output_extra.append(("allowedOutputRoot", allowed_output_root))
    resolved_output_dir = _resolve_authorized_path(
        output_dir,
        allowed_root=allowed_root,
        label="outputDir",
        extra_roots=output_extra or None,
    )

    try:
        validated_grid = validate_regular_grid(regular_grid)
    except GeometryValidationError as exc:
        raise AnnotationError(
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
        raise AnnotationError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE"},
        )
    voxel_volume_mm3 = abs(det)
    canonical_grid = {
        **regular_grid,
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in validated_grid["voxelToWorld"]],
    }

    command_id = str(patch_request.get("commandId") or "cmd").strip()
    patches = patch_request.get("patches")
    if not isinstance(patches, list) or len(patches) == 0:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "patchRequest.patches must be a non-empty array.",
            details={"field": "patches"},
        )

    partition_mode = str(patch_request.get("partitionMode") or "allow-overlap")
    if partition_mode not in VALID_PARTITION_MODES:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Unsupported partitionMode '{partition_mode}'.",
            details={"field": "partitionMode"},
        )

    is_inverse = bool(patch_request.get("isInverse", False))
    roi_ijk = patch_request.get("roiIjk")
    roi_polygon = patch_request.get("roiPolygon")
    first_seg_id = str(patches[0].get("segmentId") or "target")
    roi_tuple = _validate_roi_ijk(roi_ijk, nx, ny, nz, segment_id=first_seg_id)
    raw_auth_ids = patch_request.get("authorizedSegmentIds")
    authorized_ids: set[str] | None = (
        {str(s) for s in raw_auth_ids} if isinstance(raw_auth_ids, list) else None
    )

    target_by_id: dict[str, dict[str, Any]] = {str(s["segmentId"]): s for s in target_segments}

    # Step 1: Load all targeted segments and verify EVERY bbox, payload, and pre-value BEFORE any mutation!
    loaded_segments: dict[str, dict[str, Any]] = {}
    before_masks: dict[str, np.ndarray] = {}
    after_masks: dict[str, np.ndarray] = {}
    before_slice_digests_by_id: dict[str, list[str]] = {}
    before_logical_by_id: dict[str, str] = {}
    before_obj_digest_by_id: dict[str, str] = {}
    roles_by_id: dict[str, str] = {}
    ops_by_id: dict[str, str] = {}
    ordered_ids: list[str] = []

    precheck_failures: list[dict[str, Any]] = []
    precheck_code = "REVISION_CONFLICT"
    decoded_items: list[tuple[str, tuple[int, int, int, int, int, int], np.ndarray]] = []
    seen_patch_segs: set[str] = set()

    for item in patches:
        sid = str(item.get("segmentId") or "")
        if sid not in target_by_id:
            precheck_code = "RESOURCE_NOT_FOUND"
            precheck_failures.append(
                _obj_diag(
                    sid or "unknown",
                    "RESOURCE_NOT_FOUND",
                    "SEGMENT_NOT_FOUND",
                    f"Target segment '{sid}' not found in segmentation.",
                )
            )
            continue
        if sid in seen_patch_segs:
            precheck_code = "INVALID_ARGUMENT"
            precheck_failures.append(
                _obj_diag(
                    sid,
                    "INVALID_ARGUMENT",
                    "DUPLICATE_SEGMENT_PATCH",
                    f"Duplicate patch entry for segment '{sid}' in a single atomic batch.",
                )
            )
            continue
        seen_patch_segs.add(sid)

        seg = target_by_id[sid]
        loaded_segments[sid] = seg
        ordered_ids.append(sid)
        roles_by_id[sid] = str(item.get("role") or ("inverse-target" if is_inverse else "patch-target"))
        ops_by_id[sid] = str(item.get("operationLabel") or ("inverse-patch" if is_inverse else "apply-patch"))

        bbox = item.get("bboxIjk")
        if (
            not isinstance(bbox, (list, tuple))
            or len(bbox) != 6
            or not all(_is_strict_int(v) for v in bbox)
        ):
            precheck_code = "INVALID_ARGUMENT"
            precheck_failures.append(
                _obj_diag(
                    sid,
                    "INVALID_ARGUMENT",
                    "INVALID_PATCH_BBOX",
                    f"Invalid bboxIjk for segment '{sid}'.",
                )
            )
            continue
        x0, x1, y0, y1, z0, z1 = [int(v) for v in bbox]
        if not (0 <= x0 < x1 <= nx and 0 <= y0 < y1 <= ny and 0 <= z0 < z1 <= nz):
            precheck_code = "INVALID_ARGUMENT"
            precheck_failures.append(
                _obj_diag(
                    sid,
                    "INVALID_ARGUMENT",
                    "PATCH_OUT_OF_VOLUME_BOUNDS",
                    f"Patch bboxIjk {[x0, x1, y0, y1, z0, z1]} extends outside grid {[nx, ny, nz]}.",
                )
            )
            continue

        mask, slice_digests, logical_sha, obj_digest = _extract_segment_baseline(
            seg,
            nx=nx,
            ny=ny,
            nz=nz,
            canonical_grid=canonical_grid,
            allowed_root=allowed_root,
            allowed_input_root=allowed_input_root,
        )
        before_masks[sid] = mask
        before_slice_digests_by_id[sid] = slice_digests
        before_logical_by_id[sid] = logical_sha
        before_obj_digest_by_id[sid] = obj_digest

        # Strict Pre-Value Verification!
        before_crop = mask[z0:z1, y0:y1, x0:x1]
        actual_region_bytes = compute_region_packed_bytes(before_crop)
        actual_region_sha = hashlib.sha256(actual_region_bytes).hexdigest()

        exp_bits_b64 = item.get("expectedBeforeBitsBase64")
        exp_digest = item.get("expectedBeforeDigestSha256")
        if exp_bits_b64 is not None:
            try:
                exp_bits_bytes = base64.b64decode(str(exp_bits_b64), validate=True)
            except (binascii.Error, ValueError):
                precheck_code = "INVALID_ARGUMENT"
                precheck_failures.append(
                    _obj_diag(
                        sid,
                        "INVALID_ARGUMENT",
                        "INVALID_BEFORE_BITS_BASE64",
                        f"expectedBeforeBitsBase64 for segment '{sid}' is not valid base64.",
                    )
                )
                continue
            if exp_bits_bytes != actual_region_bytes:
                precheck_failures.append(
                    _obj_diag(
                        sid,
                        "REVISION_CONFLICT",
                        "PATCH_BEFORE_VALUE_MISMATCH",
                        f"Pre-value bitmap mismatch for segment '{sid}' in bbox {[x0, x1, y0, y1, z0, z1]}.",
                        {
                            "actualRegionDigestSha256": actual_region_sha,
                            "expectedByteLength": len(actual_region_bytes),
                            "providedByteLength": len(exp_bits_bytes),
                        },
                    )
                )
                continue

        if exp_digest is not None:
            exp_digest_norm = str(exp_digest).strip().lower()
            if exp_digest_norm != actual_region_sha and exp_digest_norm != logical_sha:
                precheck_failures.append(
                    _obj_diag(
                        sid,
                        "REVISION_CONFLICT",
                        "PATCH_BEFORE_VALUE_MISMATCH",
                        f"Pre-value digest mismatch for segment '{sid}': expected {exp_digest_norm[:16]}..., actual region {actual_region_sha[:16]}...",
                        {
                            "expectedBeforeDigestSha256": exp_digest_norm,
                            "actualRegionDigestSha256": actual_region_sha,
                            "actualLogicalMaskSha256": logical_sha,
                        },
                    )
                )
                continue

        # Load & decode XOR payload
        payload_b64 = item.get("payloadBase64")
        patch_path = item.get("patchPayloadPath")
        if patch_path is not None:
            extra_roots: list[tuple[str, str | pathlib.Path]] = []
            if allowed_input_root is not None:
                extra_roots.append(("allowedInputRoot", allowed_input_root))
            resolved_patch = _resolve_authorized_path(
                patch_path,
                allowed_root=allowed_root,
                label="patchPayloadPath",
                extra_roots=extra_roots or None,
            )
            if not resolved_patch.exists() or not resolved_patch.is_file():
                precheck_code = "CORRUPT_ASSET"
                precheck_failures.append(
                    _obj_diag(
                        sid,
                        "CORRUPT_ASSET",
                        "MISSING_PATCH_ASSET",
                        f"Stored XOR patch asset for segment '{sid}' is missing.",
                    )
                )
                continue
            raw_patch_bytes = resolved_patch.read_bytes()
        elif payload_b64 is not None:
            try:
                raw_patch_bytes = base64.b64decode(str(payload_b64), validate=True)
            except (binascii.Error, ValueError):
                precheck_code = "INVALID_ARGUMENT"
                precheck_failures.append(
                    _obj_diag(
                        sid,
                        "INVALID_ARGUMENT",
                        "INVALID_PATCH_BASE64",
                        f"Patch payloadBase64 for segment '{sid}' is not valid base64.",
                    )
                )
                continue
        else:
            precheck_code = "INVALID_ARGUMENT"
            precheck_failures.append(
                _obj_diag(
                    sid,
                    "INVALID_ARGUMENT",
                    "MISSING_PATCH_PAYLOAD",
                    f"Patch entry for segment '{sid}' is missing payload bytes.",
                )
            )
            continue

        declared_enc = str(item.get("patchEncoding") or "")
        try:
            xor_crop = _decode_incoming_patch_bytes(
                raw_bytes=raw_patch_bytes,
                declared_encoding=declared_enc,
                local_dims_xyz=(x1 - x0, y1 - y0, z1 - z0),
                segment_id=sid,
                is_inline=(patch_path is None),
            )
        except AnnotationError as exc:
            precheck_code = exc.code
            precheck_failures.append(
                _obj_diag(
                    sid,
                    exc.code,
                    (exc.details or {}).get("reason", "INVALID_PATCH_PAYLOAD"),
                    exc.message,
                )
            )
            continue

        decoded_items.append((sid, (x0, x1, y0, y1, z0, z1), xor_crop))

    if precheck_failures:
        # Prefer REVISION_CONFLICT when any pre-value mismatch occurred
        has_mismatch = any(
            f["reason"] == "PATCH_BEFORE_VALUE_MISMATCH" for f in precheck_failures
        )
        final_code = "REVISION_CONFLICT" if has_mismatch else precheck_code
        final_reason = (
            "PATCH_BEFORE_VALUE_MISMATCH" if has_mismatch else precheck_failures[0]["reason"]
        )
        raise AnnotationError(
            final_code,
            f"Atomic patch rejected ({len(precheck_failures)} object(s) failed validation): {precheck_failures[0]['message']}",
            details={
                "reason": final_reason,
                "failedObjects": precheck_failures,
            },
            suggestions=[
                "Read the latest mask region via segmentation.readMask and verify expectedBeforeDigestSha256 before retrying."
            ],
        )

    # Step 2: Apply XOR patches to target segments in memory
    combined_added = np.zeros((nz, ny, nx), dtype=bool)
    for sid, (x0, x1, y0, y1, z0, z1), xor_crop in decoded_items:
        b_mask = before_masks[sid]
        a_mask = b_mask.copy()
        a_mask[z0:z1, y0:y1, x0:x1] = np.bitwise_xor(b_mask[z0:z1, y0:y1, x0:x1], xor_crop)
        after_masks[sid] = a_mask
        combined_added |= (b_mask == 0) & (a_mask == 1)

    # Step 3: If mutually-exclusive mode (forward patch, not inverse), subtract newly added voxels from mutex neighbors
    # and strictly enforce pairwise disjointness across ALL segments in the mutually-exclusive group before writing!
    enforce_mutex_ids: list[str] | None = None
    if partition_mode == "mutually-exclusive" and not is_inverse:
        for m_seg in mutex_segments:
            m_id = str(m_seg["segmentId"])
            if m_id in loaded_segments:
                continue
            loaded_segments[m_id] = m_seg
            ordered_ids.append(m_id)
            roles_by_id[m_id] = "mutex-linked"
            ops_by_id[m_id] = "mutex-subtract"
            m_mask, m_digests, m_logical, m_obj = _extract_segment_baseline(
                m_seg,
                nx=nx,
                ny=ny,
                nz=nz,
                canonical_grid=canonical_grid,
                allowed_root=allowed_root,
                allowed_input_root=allowed_input_root,
            )
            before_masks[m_id] = m_mask
            before_slice_digests_by_id[m_id] = m_digests
            before_logical_by_id[m_id] = m_logical
            before_obj_digest_by_id[m_id] = m_obj
            m_after = m_mask.copy()
            m_after[combined_added] = 0
            after_masks[m_id] = m_after

        enforce_mutex_ids = list(ordered_ids)
        if len(enforce_mutex_ids) >= 2:
            conflict_diags: list[dict[str, Any]] = []
            seen_conflict_segs: set[str] = set()
            for i in range(len(enforce_mutex_ids)):
                for j in range(i + 1, len(enforce_mutex_ids)):
                    sa, sb = enforce_mutex_ids[i], enforce_mutex_ids[j]
                    ov = int(np.count_nonzero((after_masks[sa] > 0) & (after_masks[sb] > 0)))
                    if ov > 0:
                        if sa not in seen_conflict_segs:
                            seen_conflict_segs.add(sa)
                            conflict_diags.append(
                                _obj_diag(
                                    sa,
                                    "INVALID_ARGUMENT",
                                    "MUTEX_PATCH_OVERLAP",
                                    f"Mutually-exclusive patch produces {ov} overlapping voxel(s) between '{sa}' and '{sb}'.",
                                    {"conflictingSegmentId": sb, "overlapVoxelCount": ov},
                                )
                            )
                        if sb not in seen_conflict_segs:
                            seen_conflict_segs.add(sb)
                            conflict_diags.append(
                                _obj_diag(
                                    sb,
                                    "INVALID_ARGUMENT",
                                    "MUTEX_PATCH_OVERLAP",
                                    f"Mutually-exclusive patch produces {ov} overlapping voxel(s) between '{sb}' and '{sa}'.",
                                    {"conflictingSegmentId": sa, "overlapVoxelCount": ov},
                                )
                            )
            if conflict_diags:
                raise AnnotationError(
                    "INVALID_ARGUMENT",
                    "Atomic rejection: mutually-exclusive patch batch produces overlapping voxels across partition members.",
                    details={
                        "reason": "MUTEX_PATCH_OVERLAP",
                        "failedObjects": conflict_diags,
                    },
                    suggestions=[
                        "Ensure patches targeting segments in the same mutually-exclusive partition group do not overlap."
                    ],
                )

    # Step 4: Finalize atomically across all affected segments
    finalized = _finalize_multi_segment_updates(
        canonical_grid=canonical_grid,
        voxel_volume_mm3=voxel_volume_mm3,
        nx=nx,
        ny=ny,
        nz=nz,
        loaded_segments=loaded_segments,
        before_masks=before_masks,
        after_masks=after_masks,
        before_slice_digests_by_id=before_slice_digests_by_id,
        before_logical_by_id=before_logical_by_id,
        before_obj_digest_by_id=before_obj_digest_by_id,
        roles_by_id=roles_by_id,
        ops_by_id=ops_by_id,
        ordered_candidate_ids=ordered_ids,
        other_segments=other_segments,
        existing_overlap_summary=existing_overlap_summary,
        resolved_output_dir=resolved_output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        roi_tuple=roi_tuple,
        roi_polygon=roi_polygon,
        authorized_segment_ids=authorized_ids,
        enforce_mutex_group_ids=enforce_mutex_ids,
    )

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] segmentation.applyPatch cmd={command_id} "
            f"inverse={is_inverse} affected={finalized['affectedSegmentIds']}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        **finalized,
    }


# --- Worker JSONL Entrypoints ---


def run_annotation_apply_contour_operation(
    payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `annotation.applyContour`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        raise AnnotationError(
            getattr(exc, "code", "INVALID_ARGUMENT"),
            getattr(exc, "message", "Invalid annotation.applyContour request payload."),
            details=getattr(exc, "details", None),
            suggestions=getattr(exc, "suggestions", None),
        ) from exc

    regular_grid = payload.get("regularGrid")
    target_segment = payload.get("targetSegment")
    mutex_segments = payload.get("mutexSegments", [])
    other_segments = payload.get("otherSegments", [])
    existing_overlap_summary = payload.get("existingOverlapSummary", [])
    contour = payload.get("contour")
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(regular_grid, dict):
        raise AnnotationError("INVALID_ARGUMENT", "regularGrid must be a JSON object.")
    if not isinstance(target_segment, dict):
        raise AnnotationError("INVALID_ARGUMENT", "targetSegment must be a JSON object.")
    if not isinstance(mutex_segments, list):
        raise AnnotationError("INVALID_ARGUMENT", "mutexSegments must be an array.")
    if not isinstance(other_segments, list):
        raise AnnotationError("INVALID_ARGUMENT", "otherSegments must be an array.")
    if not isinstance(existing_overlap_summary, list):
        raise AnnotationError("INVALID_ARGUMENT", "existingOverlapSummary must be an array.")
    if not isinstance(contour, dict):
        raise AnnotationError("INVALID_ARGUMENT", "contour must be a JSON object.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise AnnotationError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")

    return apply_contour_operation(
        regular_grid=regular_grid,
        target_segment=target_segment,
        mutex_segments=mutex_segments,
        other_segments=other_segments,
        existing_overlap_summary=existing_overlap_summary,
        contour=contour,
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        allowed_output_root=allowed_output_root,
        emit_stderr=emit_stderr,
    )


def run_segmentation_apply_patch_operation(
    payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `segmentation.applyPatch`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        raise AnnotationError(
            getattr(exc, "code", "INVALID_ARGUMENT"),
            getattr(exc, "message", "Invalid segmentation.applyPatch request payload."),
            details=getattr(exc, "details", None),
            suggestions=getattr(exc, "suggestions", None),
        ) from exc

    regular_grid = payload.get("regularGrid")
    target_segments = payload.get("targetSegments")
    mutex_segments = payload.get("mutexSegments", [])
    other_segments = payload.get("otherSegments", [])
    existing_overlap_summary = payload.get("existingOverlapSummary", [])
    patch_request = payload.get("patchRequest")
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(regular_grid, dict):
        raise AnnotationError("INVALID_ARGUMENT", "regularGrid must be a JSON object.")
    if not isinstance(target_segments, list) or len(target_segments) == 0:
        raise AnnotationError("INVALID_ARGUMENT", "targetSegments must be a non-empty array.")
    if not isinstance(mutex_segments, list):
        raise AnnotationError("INVALID_ARGUMENT", "mutexSegments must be an array.")
    if not isinstance(other_segments, list):
        raise AnnotationError("INVALID_ARGUMENT", "otherSegments must be an array.")
    if not isinstance(existing_overlap_summary, list):
        raise AnnotationError("INVALID_ARGUMENT", "existingOverlapSummary must be an array.")
    if not isinstance(patch_request, dict):
        raise AnnotationError("INVALID_ARGUMENT", "patchRequest must be a JSON object.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise AnnotationError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")

    return apply_patch_operation(
        regular_grid=regular_grid,
        target_segments=target_segments,
        mutex_segments=mutex_segments,
        other_segments=other_segments,
        existing_overlap_summary=existing_overlap_summary,
        patch_request=patch_request,
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        allowed_output_root=allowed_output_root,
        emit_stderr=emit_stderr,
    )
