"""Deterministic physical-mm stroke rasterization, XOR patching, and incremental D05 updates.

Implements Medical Spatial MS-20 (ANN-01.a, docs/plan.md §5.5, §7.1–7.2; Decisions D05, T2):
- Deterministic physical-mm disk/capsule rasterization on orthogonal slices (axial, coronal,
  sagittal) using exact RegularGrid voxelToWorld affine voxel centers (accurate under
  anisotropic spacing and oblique orientation).
- Enforces volume bounds and optional authorized roiIjk bounds strictly before mutation.
- Applies authoritative Worker rasterization strictly once even when a clientPatch is also
  submitted alongside the geometry command.
- Encodes XOR patch using whichever is smaller between run-length XOR (`rle-xor`) and
  row-packed local bitmap XOR (`bitmap-xor`), with full reversible decode verification.
- Recomputes canonical per-slice SHA-256 digests ONLY for changed Z slices (leaving
  unchanged slice digests untouched) and updates pairwise overlaps incrementally on
  changed slices without modifying any other segment.
- Detects 0-voxel no-op strokes cleanly without emitting spurious checkpoint or patch files.
"""

from __future__ import annotations

import hashlib
import json
import math
import pathlib
from collections.abc import Callable
from typing import Any

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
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
    MaskCheckpointReader,
    MaskCodecError,
    encode_mask_checkpoint,
    validate_mask_checkpoint_manifest,
)
from .seg_import import (
    _read_and_verify_chunk_from_file,
    compute_canonical_slice_digest,
    compute_collection_content_digest_sha256,
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)

MAX_STROKE_RADIUS_MM = 200.0
MAX_STROKE_POINTS = 4096
MAX_STROKE_CANDIDATE_PIXELS = 4_000_000
SLICE_COPLANARITY_TOLERANCE_VOXELS = 0.5001

XOR_PATCH_MAGIC = b"MXP1"
XOR_ENCODING_CODE_RLE = 1
XOR_ENCODING_CODE_BITMAP = 2


class AnnotationError(Exception):
    """Structured annotation worker error with path-redacted public messages."""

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
            f"Annotation operation failed with {code}.",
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
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _logical_mask_sha256_from_slice_digests(
    nx: int,
    ny: int,
    nz: int,
    slice_digests: list[str],
) -> str:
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


def _compute_segmentation_logical_digest(
    regular_grid: dict[str, Any],
    segments: list[dict[str, Any]],
) -> str:
    ordered = sorted(segments, key=lambda item: int(item["segmentNumber"]))
    seg_digest_input = {
        "version": 1,
        "grid": regular_grid,
        "segments": [
            {
                "segmentNumber": int(s["segmentNumber"]),
                "segmentLabel": str(s["label"]),
                "logicalMaskSha256": str(s["logicalMaskSha256"]),
            }
            for s in ordered
        ],
    }
    return hashlib.sha256(
        json.dumps(seg_digest_input, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).hexdigest()


# --- Reversible XOR Patch Encoding (rle-xor vs bitmap-xor, smallest wins) ---


def _encode_uleb128(value: int, out: bytearray) -> None:
    v = int(value)
    while True:
        byte = v & 0x7F
        v >>= 7
        if v:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            break


def _decode_uleb128(buf: memoryview, offset: int) -> tuple[int, int]:
    result = 0
    shift = 0
    n = len(buf)
    while offset < n:
        byte = int(buf[offset])
        offset += 1
        result |= (byte & 0x7F) << shift
        if (byte & 0x80) == 0:
            return result, offset
        shift += 7
        if shift > 63:
            raise AnnotationError("CORRUPT_ASSET", "Malformed ULEB128 varint in RLE XOR patch.")
    raise AnnotationError("CORRUPT_ASSET", "Truncated ULEB128 varint in RLE XOR patch.")


def encode_rle_xor_patch(xor_crop_zyx: np.ndarray) -> bytes:
    """Encode a 3D binary XOR crop [lz, ly, lx] as alternating 0/1 ULEB128 run lengths."""
    flat = (xor_crop_zyx.ravel(order="C") != 0).astype(np.uint8, copy=False)
    out = bytearray(XOR_PATCH_MAGIC)
    out.append(XOR_ENCODING_CODE_RLE)
    if flat.size == 0:
        return bytes(out)

    first_val = int(flat[0])
    out.append(first_val)
    changes = np.flatnonzero(flat[1:] != flat[:-1]) + 1
    boundaries = np.concatenate(([0], changes, [flat.size]))
    runs = np.diff(boundaries)
    for run_len in runs.tolist():
        _encode_uleb128(int(run_len), out)
    return bytes(out)


def encode_bitmap_xor_patch(xor_crop_zyx: np.ndarray) -> bytes:
    """Encode a 3D binary XOR crop [lz, ly, lx] as row-wise LSB-first bit-packed bitmap."""
    crop_u8 = (xor_crop_zyx != 0).astype(np.uint8, copy=False)
    packed = np.ascontiguousarray(np.packbits(crop_u8, axis=2, bitorder="little"))
    out = bytearray(XOR_PATCH_MAGIC)
    out.append(XOR_ENCODING_CODE_BITMAP)
    out.extend(packed.tobytes(order="C"))
    return bytes(out)


def encode_optimal_xor_patch(
    xor_crop_zyx: np.ndarray,
) -> tuple[str, bytes, int, int]:
    """Encode a non-empty XOR crop with both rle-xor and bitmap-xor, returning the smaller."""
    rle_bytes = encode_rle_xor_patch(xor_crop_zyx)
    bitmap_bytes = encode_bitmap_xor_patch(xor_crop_zyx)
    if len(rle_bytes) <= len(bitmap_bytes):
        return "rle-xor", rle_bytes, len(rle_bytes), len(bitmap_bytes)
    return "bitmap-xor", bitmap_bytes, len(rle_bytes), len(bitmap_bytes)


def decode_xor_patch(
    patch_bytes: bytes | bytearray | memoryview,
    local_dims_xyz: tuple[int, int, int] | list[int],
) -> tuple[str, np.ndarray]:
    """Decode a stored rle-xor or bitmap-xor patch back into [lz, ly, lx] uint8 {0, 1}."""
    view = memoryview(patch_bytes)
    if len(view) < 5 or bytes(view[:4]) != XOR_PATCH_MAGIC:
        raise AnnotationError("CORRUPT_ASSET", "Invalid XOR patch magic header.")
    lx, ly, lz = int(local_dims_xyz[0]), int(local_dims_xyz[1]), int(local_dims_xyz[2])
    total = lx * ly * lz
    enc_code = int(view[4])

    if enc_code == XOR_ENCODING_CODE_BITMAP:
        row_stride = math.ceil(lx / 8)
        expected_len = 5 + lz * ly * row_stride
        if len(view) != expected_len:
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Bitmap XOR patch byte length {len(view)} does not match expected {expected_len}.",
            )
        packed = np.frombuffer(view[5:], dtype=np.uint8).reshape((lz, ly, row_stride))
        unpacked = np.unpackbits(packed, axis=2, count=lx, bitorder="little")
        return "bitmap-xor", np.ascontiguousarray(unpacked)

    if enc_code == XOR_ENCODING_CODE_RLE:
        if total == 0:
            return "rle-xor", np.zeros((lz, ly, lx), dtype=np.uint8)
        if len(view) < 6:
            raise AnnotationError("CORRUPT_ASSET", "Truncated RLE XOR patch.")
        cur_val = int(view[5])
        if cur_val not in (0, 1):
            raise AnnotationError("CORRUPT_ASSET", "Invalid initial bit value in RLE XOR patch.")
        flat = np.empty(total, dtype=np.uint8)
        pos = 0
        offset = 6
        while offset < len(view):
            run_len, offset = _decode_uleb128(view, offset)
            if run_len <= 0 or pos + run_len > total:
                raise AnnotationError("CORRUPT_ASSET", "RLE XOR patch run length exceeds crop size.")
            flat[pos : pos + run_len] = cur_val
            pos += run_len
            cur_val ^= 1
        if pos != total:
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"RLE XOR patch decoded {pos} bits, expected {total}.",
            )
        return "rle-xor", flat.reshape((lz, ly, lx))

    raise AnnotationError("UNSUPPORTED_FORMAT", f"Unsupported XOR patch encoding code {enc_code}.")


# --- Deterministic Physical-mm Stroke Rasterizer ---


def rasterize_physical_mm_stroke(
    *,
    regular_grid: dict[str, Any],
    plane: str,
    slice_index: int,
    points_lps: list[list[float]],
    radius_mm: float,
    roi_ijk: list[int] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Rasterize a physical-mm brush/erase polyline on an orthogonal slice.

    Returns (hit_z, hit_y, hit_x) integer coordinate arrays strictly verified to lie within
    both the RegularGrid dimensions and optional authorized roiIjk bounds.
    """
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
    dims = (nx, ny, nz)

    if plane == "axial":
        slice_axis, u_axis, v_axis = 2, 0, 1
    elif plane == "coronal":
        slice_axis, u_axis, v_axis = 1, 0, 2
    elif plane == "sagittal":
        slice_axis, u_axis, v_axis = 0, 1, 2
    else:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Unsupported slice plane '{plane}'; expected 'axial', 'coronal', or 'sagittal'.",
            details={"field": "plane"},
        )

    if not _is_strict_int(slice_index) or slice_index < 0 or slice_index >= dims[slice_axis]:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"sliceIndex {slice_index} is out of bounds for {plane} plane [0, {dims[slice_axis]}).",
            details={
                "reason": "SLICE_OUT_OF_BOUNDS",
                "plane": plane,
                "sliceIndex": slice_index,
                "planeDepth": dims[slice_axis],
            },
        )

    if not _is_finite_number(radius_mm) or float(radius_mm) <= 0.0:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "radiusMm must be a positive finite physical length in millimeters.",
            details={"reason": "INVALID_RADIUS_MM", "field": "radiusMm"},
        )
    radius = float(radius_mm)
    if radius > MAX_STROKE_RADIUS_MM:
        raise AnnotationError(
            "LIMIT_EXCEEDED",
            f"Stroke radius {radius} mm exceeds maximum allowed radius of {MAX_STROKE_RADIUS_MM} mm.",
            details={
                "reason": "STROKE_RADIUS_LIMIT_EXCEEDED",
                "radiusMm": radius,
                "maxRadiusMm": MAX_STROKE_RADIUS_MM,
            },
            suggestions=[f"Use a physical brush radius <= {MAX_STROKE_RADIUS_MM} mm."],
        )

    if not isinstance(points_lps, list) or len(points_lps) == 0 or len(points_lps) > MAX_STROKE_POINTS:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"pointsLPS must contain between 1 and {MAX_STROKE_POINTS} 3D LPS points.",
            details={"field": "pointsLPS"},
        )

    pts_list: list[list[float]] = []
    for idx, pt in enumerate(points_lps):
        if not isinstance(pt, (list, tuple)) or len(pt) != 3 or not all(_is_finite_number(c) for c in pt):
            raise AnnotationError(
                "INVALID_ARGUMENT",
                f"pointsLPS[{idx}] must contain 3 finite numeric coordinates in mm.",
                details={"reason": "INVALID_STROKE_POINT", "pointIndex": idx},
            )
        pts_list.append([float(pt[0]), float(pt[1]), float(pt[2])])
    pts = np.array(pts_list, dtype=np.float64)  # shape (M, 3)

    if roi_ijk is not None:
        if (
            not isinstance(roi_ijk, (list, tuple))
            or len(roi_ijk) != 6
            or not all(_is_strict_int(v) for v in roi_ijk)
        ):
            raise AnnotationError(
                "INVALID_ARGUMENT",
                "roiIjk must be a 6-integer half-open tuple [x0, x1, y0, y1, z0, z1].",
                details={"field": "roiIjk"},
            )
        rx0, rx1, ry0, ry1, rz0, rz1 = [int(v) for v in roi_ijk]
        if not (0 <= rx0 < rx1 <= nx and 0 <= ry0 < ry1 <= ny and 0 <= rz0 < rz1 <= nz):
            raise AnnotationError(
                "INVALID_ARGUMENT",
                f"roiIjk {[rx0, rx1, ry0, ry1, rz0, rz1]} is outside grid dimensions {[nx, ny, nz]}.",
                details={"reason": "INVALID_ROI_BOUNDS", "roiIjk": [rx0, rx1, ry0, ry1, rz0, rz1]},
            )
        roi_ranges = ((rx0, rx1), (ry0, ry1), (rz0, rz1))
        if not (roi_ranges[slice_axis][0] <= slice_index < roi_ranges[slice_axis][1]):
            raise AnnotationError(
                "PERMISSION_DENIED",
                f"Stroke sliceIndex {slice_index} on {plane} plane falls outside authorized roiIjk.",
                details={
                    "reason": "STROKE_OUT_OF_ROI",
                    "plane": plane,
                    "sliceIndex": slice_index,
                    "roiIjk": [rx0, rx1, ry0, ry1, rz0, rz1],
                },
            )
    else:
        roi_ranges = None

    v2w = np.array(validated_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(v2w[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise AnnotationError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE"},
        )
    w2v = np.linalg.inv(v2w)

    # Transform all stroke vertices from LPS mm to continuous voxel coordinates
    pts_hom = np.concatenate([pts, np.ones((pts.shape[0], 1), dtype=np.float64)], axis=1)
    q_pts = (pts_hom @ w2v.T)[:, :3]  # shape (M, 3)

    # Verify coplanarity with requested orthogonal slice
    slice_deltas = np.abs(q_pts[:, slice_axis] - float(slice_index))
    max_slice_delta = float(np.max(slice_deltas))
    if max_slice_delta > SLICE_COPLANARITY_TOLERANCE_VOXELS:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Stroke point deviates from {plane} slice {slice_index} by {max_slice_delta:.4f} voxels.",
            details={
                "reason": "STROKE_POINT_OFF_SLICE",
                "plane": plane,
                "sliceIndex": slice_index,
                "maxSliceDeltaVoxels": round(max_slice_delta, 6),
            },
        )

    # Verify stroke vertices themselves fall within volume bounds
    for axis_idx, dim_limit in enumerate(dims):
        if float(np.min(q_pts[:, axis_idx])) < -0.5 or float(np.max(q_pts[:, axis_idx])) > float(dim_limit) - 0.5:
            raise AnnotationError(
                "INVALID_ARGUMENT",
                "Stroke vertex falls outside the target segmentation volume bounds.",
                details={
                    "reason": "STROKE_OUT_OF_VOLUME_BOUNDS",
                    "dimensionsXYZ": [nx, ny, nz],
                },
            )

    # Conservative in-plane integer candidate bounding box (unclamped so out-of-bounds hits are detected!)
    inv_norm_u = float(np.linalg.norm(w2v[u_axis, :3]))
    inv_norm_v = float(np.linalg.norm(w2v[v_axis, :3]))
    pad_u = int(math.ceil(radius * inv_norm_u)) + 1
    pad_v = int(math.ceil(radius * inv_norm_v)) + 1

    u_min = int(math.floor(float(np.min(q_pts[:, u_axis])))) - pad_u
    u_max = int(math.ceil(float(np.max(q_pts[:, u_axis])))) + pad_u
    v_min = int(math.floor(float(np.min(q_pts[:, v_axis])))) - pad_v
    v_max = int(math.ceil(float(np.max(q_pts[:, v_axis])))) + pad_v

    cand_u_len = u_max - u_min + 1
    cand_v_len = v_max - v_min + 1
    if cand_u_len * cand_v_len > MAX_STROKE_CANDIDATE_PIXELS:
        raise AnnotationError(
            "LIMIT_EXCEEDED",
            "Stroke bounding region exceeds single-stroke candidate voxel limit.",
            details={
                "reason": "STROKE_FOOTPRINT_LIMIT_EXCEEDED",
                "candidatePixels": cand_u_len * cand_v_len,
                "maxCandidatePixels": MAX_STROKE_CANDIDATE_PIXELS,
            },
        )

    u_coords = np.arange(u_min, u_max + 1, dtype=np.int64)
    v_coords = np.arange(v_min, v_max + 1, dtype=np.int64)
    vv, uu = np.meshgrid(v_coords, u_coords, indexing="ij")  # shape (cand_v, cand_u)

    origin_slice = v2w[:3, 3] + float(slice_index) * v2w[:3, slice_axis]
    step_u = v2w[:3, u_axis]
    step_v = v2w[:3, v_axis]

    # Exact LPS world coordinates of every candidate voxel center on the orthogonal slice
    world = (
        origin_slice.reshape((1, 1, 3))
        + uu[:, :, np.newaxis].astype(np.float64) * step_u.reshape((1, 1, 3))
        + vv[:, :, np.newaxis].astype(np.float64) * step_v.reshape((1, 1, 3))
    )  # shape (cand_v, cand_u, 3)

    # Exact Euclidean distance squared in LPS mm to polyline (point or capsule segments)
    if pts.shape[0] == 1:
        diff = world - pts[0].reshape((1, 1, 3))
        min_dist_sq = np.einsum("ijk,ijk->ij", diff, diff)
    else:
        min_dist_sq = np.full((cand_v_len, cand_u_len), np.inf, dtype=np.float64)
        for seg_idx in range(pts.shape[0] - 1):
            a = pts[seg_idx]
            b = pts[seg_idx + 1]
            ab = b - a
            ab_len_sq = float(np.dot(ab, ab))
            wa = world - a.reshape((1, 1, 3))
            if ab_len_sq <= 1e-18:
                seg_dist_sq = np.einsum("ijk,ijk->ij", wa, wa)
            else:
                t = np.einsum("ijk,k->ij", wa, ab) / ab_len_sq
                t = np.clip(t, 0.0, 1.0)
                closest = a.reshape((1, 1, 3)) + t[:, :, np.newaxis] * ab.reshape((1, 1, 3))
                d = world - closest
                seg_dist_sq = np.einsum("ijk,ijk->ij", d, d)
            np.minimum(min_dist_sq, seg_dist_sq, out=min_dist_sq)

    threshold_sq = (radius + 1e-9) ** 2
    hit_mask = min_dist_sq <= threshold_sq
    hit_v_idx, hit_u_idx = np.nonzero(hit_mask)

    if hit_v_idx.size == 0:
        # Even if 0 voxel centers fell inside tiny radius, still verify vertices respect roiIjk
        if roi_ranges is not None:
            for axis_idx, (r0, r1) in enumerate(roi_ranges):
                if float(np.min(q_pts[:, axis_idx])) < float(r0) - 0.5 or float(np.max(q_pts[:, axis_idx])) > float(r1) - 0.5:
                    raise AnnotationError(
                        "PERMISSION_DENIED",
                        "Stroke falls outside authorized roiIjk bounds.",
                        details={"reason": "STROKE_OUT_OF_ROI", "roiIjk": list(roi_ijk)},
                    )
        empty_arr = np.empty(0, dtype=np.int64)
        return empty_arr, empty_arr, empty_arr

    hit_u = u_coords[hit_u_idx]
    hit_v = v_coords[hit_v_idx]

    # Map back to global (x, y, z)
    hit_axes: list[np.ndarray] = [np.empty(0, dtype=np.int64)] * 3
    hit_axes[u_axis] = hit_u
    hit_axes[v_axis] = hit_v
    hit_axes[slice_axis] = np.full(hit_u.shape, int(slice_index), dtype=np.int64)
    hit_x, hit_y, hit_z = hit_axes[0], hit_axes[1], hit_axes[2]

    # Strictly reject any stroke voxel extending outside volume bounds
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
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Stroke extends outside target segmentation volume bounds ({oob_count} voxel(s) out of bounds).",
            details={
                "reason": "STROKE_OUT_OF_VOLUME_BOUNDS",
                "outOfBoundsVoxelCount": oob_count,
                "dimensionsXYZ": [nx, ny, nz],
            },
            suggestions=["Keep stroke points and physical radiusMm strictly inside the volume bounds."],
        )

    # Strictly reject any stroke voxel extending outside authorized roiIjk
    if roi_ranges is not None and roi_ijk is not None:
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
            raise AnnotationError(
                "PERMISSION_DENIED",
                f"Stroke extends outside authorized roiIjk ({oob_roi_count} voxel(s) outside authorized ROI).",
                details={
                    "reason": "STROKE_OUT_OF_ROI",
                    "outOfRoiVoxelCount": oob_roi_count,
                    "roiIjk": [int(v) for v in roi_ijk],
                },
                suggestions=["Restrict the stroke to stay strictly within the authorized roiIjk."],
            )

    return hit_z, hit_y, hit_x


def _point_in_polygon_2d_exact(
    px: np.ndarray,
    py: np.ndarray,
    poly_x: np.ndarray,
    poly_y: np.ndarray,
) -> np.ndarray:
    """Vectorized exact even-odd ray-casting point-in-polygon with deterministic boundary inclusion."""
    n = poly_x.shape[0]
    inside = np.zeros(px.shape, dtype=bool)
    on_edge = np.zeros(px.shape, dtype=bool)
    eps_sq = (1e-9) ** 2

    for i in range(n):
        j = (i + 1) % n
        x1 = float(poly_x[i])
        y1 = float(poly_y[i])
        x2 = float(poly_x[j])
        y2 = float(poly_y[j])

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

        cond = (y1 > py) != (y2 > py)
        if np.any(cond):
            x_intersect = x1 + (py - y1) * (x2 - x1) / (dy if abs(dy) > 1e-24 else 1.0)
            inside ^= cond & (px < x_intersect)

    return inside | on_edge


def evaluate_roi_polygon_membership(
    *,
    v2w: np.ndarray,
    cx: np.ndarray,
    cy: np.ndarray,
    cz: np.ndarray,
    roi_polygon: dict[str, Any],
) -> np.ndarray:
    """Validate roiPolygon geometry and return a boolean mask of voxels inside it."""
    if not isinstance(roi_polygon, dict):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon must be an object.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )
    plane = str(roi_polygon.get("plane") or "")
    if plane == "axial":
        slice_axis, u_axis = 2, 0
    elif plane == "coronal":
        slice_axis, u_axis = 1, 0
    elif plane == "sagittal":
        slice_axis, u_axis = 0, 1
    else:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Invalid roiPolygon plane '{plane}'.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )

    slice_range = roi_polygon.get("sliceRange")
    if (
        not isinstance(slice_range, (list, tuple))
        or len(slice_range) != 2
        or not all(_is_strict_int(v) for v in slice_range)
        or int(slice_range[1]) <= int(slice_range[0])
    ):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.sliceRange must be a half-open integer pair [start, end) with start < end.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )
    s0, s1 = int(slice_range[0]), int(slice_range[1])

    raw_origin = roi_polygon.get("planeOriginLPS")
    raw_normal = roi_polygon.get("normalLPS")
    if (
        not isinstance(raw_origin, (list, tuple))
        or len(raw_origin) != 3
        or not all(_is_finite_number(v) for v in raw_origin)
    ):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.planeOriginLPS must be a 3-element finite LPS vector.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )
    if (
        not isinstance(raw_normal, (list, tuple))
        or len(raw_normal) != 3
        or not all(_is_finite_number(v) for v in raw_normal)
    ):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.normalLPS must be a 3-element finite LPS vector.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )

    origin = np.array(raw_origin, dtype=np.float64)
    normal = np.array(raw_normal, dtype=np.float64)
    n_norm = float(np.linalg.norm(normal))
    if not math.isfinite(n_norm) or n_norm <= 1e-12:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.normalLPS must be a non-zero unit vector.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )
    unit_n = normal / n_norm

    step_u = v2w[:3, u_axis]
    proj_u = float(np.dot(step_u, unit_n))
    tang = step_u - proj_u * unit_n
    if float(np.linalg.norm(tang)) <= 1e-9:
        cand = np.array(
            [1.0, 0.0, 0.0] if abs(unit_n[0]) < 0.9 else [0.0, 1.0, 0.0],
            dtype=np.float64,
        )
        tang = cand - float(np.dot(cand, unit_n)) * unit_n
    b1 = tang / float(np.linalg.norm(tang))
    b2 = np.cross(unit_n, b1)
    b2 = b2 / float(np.linalg.norm(b2))

    raw_pts = roi_polygon.get("polygonLPS")
    if not isinstance(raw_pts, (list, tuple)) or len(raw_pts) < 3:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.polygonLPS must have at least 3 3D LPS vertices.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )
    try:
        pts = np.array(raw_pts, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.polygonLPS must contain finite 3D LPS vertices.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        ) from exc
    if pts.ndim != 2 or pts.shape[0] < 3 or pts.shape[1] != 3 or not np.all(np.isfinite(pts)):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "roiPolygon.polygonLPS must have at least 3 finite 3D LPS vertices.",
            details={"reason": "INVALID_ROI_BOUNDS"},
        )

    if cx.size == 0:
        return np.zeros(0, dtype=bool)

    slice_coords = (cx, cy, cz)[slice_axis]
    in_slice = (slice_coords >= s0) & (slice_coords < s1)

    rel_poly = pts - origin.reshape((1, 3))
    poly_x = rel_poly @ b1
    poly_y = rel_poly @ b2

    ijk = np.stack(
        [cx.astype(np.float64), cy.astype(np.float64), cz.astype(np.float64)],
        axis=1,
    )
    world = ijk @ v2w[:3, :3].T + v2w[:3, 3].reshape((1, 3))
    rel_vox = world - origin.reshape((1, 3))
    vox_px = rel_vox @ b1
    vox_py = rel_vox @ b2

    inside_poly = _point_in_polygon_2d_exact(vox_px, vox_py, poly_x, poly_y)
    return in_slice & inside_poly


def count_voxels_outside_roi_polygon(
    *,
    v2w: np.ndarray,
    cx: np.ndarray,
    cy: np.ndarray,
    cz: np.ndarray,
    roi_polygon: dict[str, Any],
) -> int:
    """Count modified voxels (cx, cy, cz) falling outside a coplanar slice ROI polygon constraint."""
    if cx.size == 0:
        return 0
    inside = evaluate_roi_polygon_membership(
        v2w=v2w,
        cx=cx,
        cy=cy,
        cz=cz,
        roi_polygon=roi_polygon,
    )
    return int(np.count_nonzero(~inside))


# --- Selective D05 Checkpoint Helpers ---


def _decode_segment_full_mask(
    checkpoint_manifest: dict[str, Any],
    checkpoint_payload_path: str | pathlib.Path | None,
    *,
    allowed_root: str | pathlib.Path | None,
    allowed_input_root: str | pathlib.Path | None,
) -> np.ndarray:
    try:
        info = validate_mask_checkpoint_manifest(checkpoint_manifest)
    except MaskCodecError as exc:
        raise AnnotationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = int(info["nx"]), int(info["ny"]), int(info["nz"])
    if info["empty"]:
        return np.zeros((nz, ny, nx), dtype=np.uint8, order="C")

    if not checkpoint_payload_path:
        raise AnnotationError(
            "CORRUPT_ASSET",
            "Non-empty segment checkpoint requires checkpointPayloadPath.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD_PATH"},
        )

    extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if allowed_input_root is not None:
        extra_roots.append(("allowedInputRoot", allowed_input_root))
    resolved = _resolve_authorized_path(
        checkpoint_payload_path,
        allowed_root=allowed_root,
        label="checkpointPayloadPath",
        extra_roots=extra_roots or None,
    )
    if not resolved.exists() or not resolved.is_file():
        raise AnnotationError(
            "CORRUPT_ASSET",
            "Segment checkpoint payload file is missing from immutable storage.",
            details={"reason": "MISSING_CHECKPOINT_ASSET"},
        )

    payload_bytes = resolved.read_bytes()
    try:
        return MaskCheckpointReader(checkpoint_manifest, payload_bytes).decode_full_mask()
    except MaskCodecError as exc:
        raise AnnotationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _read_segment_slices_selective(
    checkpoint_manifest: dict[str, Any],
    checkpoint_payload_path: str | pathlib.Path | None,
    z_indices: list[int],
    *,
    allowed_root: str | pathlib.Path | None,
    allowed_input_root: str | pathlib.Path | None,
) -> dict[int, np.ndarray]:
    """Decode ONLY the D05 chunks needed to read specific global Z slices for overlap delta."""
    try:
        info = validate_mask_checkpoint_manifest(checkpoint_manifest)
    except MaskCodecError as exc:
        raise AnnotationError(exc.code, exc.message, details=exc.details) from exc

    nx, ny = int(info["nx"]), int(info["ny"])
    result: dict[int, np.ndarray] = {}
    if info["empty"] or info["bbox"] is None or not z_indices:
        return result

    bx0, bx1, by0, by1, bz0, bz1 = info["bbox"]
    wanted_z = sorted({int(z) for z in z_indices if bz0 <= int(z) < bz1})
    if not wanted_z:
        return result

    if not checkpoint_payload_path:
        raise AnnotationError(
            "CORRUPT_ASSET",
            "Non-empty segment checkpoint requires checkpointPayloadPath.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD_PATH"},
        )

    extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if allowed_input_root is not None:
        extra_roots.append(("allowedInputRoot", allowed_input_root))
    resolved = _resolve_authorized_path(
        checkpoint_payload_path,
        allowed_root=allowed_root,
        label="checkpointPayloadPath",
        extra_roots=extra_roots or None,
    )
    if not resolved.exists() or not resolved.is_file():
        raise AnnotationError(
            "CORRUPT_ASSET",
            "Segment checkpoint payload file is missing from immutable storage.",
            details={"reason": "MISSING_CHECKPOINT_ASSET"},
        )

    lx: int = info["lx"]
    ly: int = info["ly"]
    row_stride: int = info["row_stride_bytes"]
    codec: str = info["codec"]
    zstd_decompressor = zstd.ZstdDecompressor() if codec == "zstd" else None
    wanted_set = set(wanted_z)

    intersecting_chunks = [
        entry
        for entry in info["chunks"]
        if any(int(entry["globalZStart"]) <= z < int(entry["globalZEnd"]) for z in wanted_z)
    ]

    try:
        with resolved.open("rb") as fh:
            for entry in intersecting_chunks:
                raw_chunk = _read_and_verify_chunk_from_file(
                    fh,
                    entry,
                    codec=codec,
                    zstd_decompressor=zstd_decompressor,
                )
                gz_s = int(entry["globalZStart"])
                gz_e = int(entry["globalZEnd"])
                packed_chunk = np.frombuffer(raw_chunk, dtype=np.uint8).reshape(
                    (gz_e - gz_s, ly, row_stride)
                )
                unpacked_chunk = np.unpackbits(
                    packed_chunk,
                    axis=2,
                    count=lx,
                    bitorder="little",
                )
                for gz in range(gz_s, gz_e):
                    if gz in wanted_set:
                        plane = np.zeros((ny, nx), dtype=np.uint8)
                        plane[by0:by1, bx0:bx1] = unpacked_chunk[gz - gz_s]
                        result[gz] = plane
    except MaskCodecError as exc:
        raise AnnotationError(exc.code, exc.message, details=exc.details) from exc

    return result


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


# --- Main Worker Operation: annotation.applyStroke ---


def apply_stroke_operation(
    *,
    regular_grid: dict[str, Any],
    target_segment: dict[str, Any],
    other_segments: list[dict[str, Any]],
    existing_overlap_summary: list[dict[str, Any]],
    stroke: dict[str, Any],
    output_dir: str | pathlib.Path,
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    allowed_output_root: str | pathlib.Path | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Deterministically apply one physical-mm brush/erase stroke and emit XOR patch + D05 checkpoint."""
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

    op = str(stroke.get("operation") or "")
    if op not in ("paint", "erase"):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Unsupported stroke operation '{op}'; expected 'paint' or 'erase'.",
            details={"field": "operation"},
        )

    command_id = str(stroke.get("commandId") or "cmd").strip()
    plane = str(stroke.get("plane") or "")
    slice_index = stroke.get("sliceIndex")
    points_lps = stroke.get("pointsLPS")
    radius_mm = stroke.get("radiusMm")
    roi_ijk = stroke.get("roiIjk")
    roi_polygon = stroke.get("roiPolygon")
    client_patch_superseded = bool(stroke.get("clientPatchSuperseded", False))

    # Step 1: Deterministic physical-mm rasterization & bounds checks (STRICTLY ONCE)
    hit_z, hit_y, hit_x = rasterize_physical_mm_stroke(
        regular_grid=canonical_grid,
        plane=plane,
        slice_index=slice_index,
        points_lps=points_lps,
        radius_mm=radius_mm,
        roi_ijk=roi_ijk,
    )

    if roi_polygon is not None and hit_x.size > 0:
        oob_poly = count_voxels_outside_roi_polygon(
            v2w=v2w,
            cx=hit_x,
            cy=hit_y,
            cz=hit_z,
            roi_polygon=roi_polygon,
        )
        if oob_poly > 0:
            raise AnnotationError(
                "PERMISSION_DENIED",
                f"Stroke extends outside authorized roiPolygon ({oob_poly} voxel(s) outside polygon ROI).",
                details={
                    "reason": "STROKE_OUT_OF_ROI",
                    "roiConstraint": "polygon",
                    "outOfRoiVoxelCount": oob_poly,
                },
                suggestions=[
                    "Restrict all modified voxels strictly inside the authorized comment edit ROI polygon."
                ],
            )

    # Step 2: Decode target segment mask
    seg_id = str(target_segment["segmentId"])
    seg_num = int(target_segment["segmentNumber"])
    seg_label = str(target_segment["label"])
    before_ckpt_manifest = target_segment["checkpointIndex"]
    before_ckpt_path = target_segment.get("checkpointPayloadPath")

    before_mask = _decode_segment_full_mask(
        before_ckpt_manifest,
        before_ckpt_path,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
    )

    voxel_count_before = int(np.count_nonzero(before_mask))
    before_slice_digests_raw = list(target_segment.get("sliceDigestsSha256") or [])
    if len(before_slice_digests_raw) == nz:
        before_slice_digests = [str(d) for d in before_slice_digests_raw]
        before_logical_sha = _logical_mask_sha256_from_slice_digests(
            nx, ny, nz, before_slice_digests
        )
    else:
        before_slice_digests, before_logical_sha = compute_slice_digests_and_logical_sha256(
            before_mask
        )

    before_object_digest = compute_object_digest_sha256(
        regular_grid=canonical_grid,
        segment_id=seg_id,
        segment_number=seg_num,
        label=seg_label,
        category=target_segment.get("segmentedPropertyCategory"),
        prop_type=target_segment.get("segmentedPropertyType"),
        slice_digests=before_slice_digests,
    )

    # Step 3: Apply paint or erase strictly once on a copy of before_mask
    after_mask = before_mask.copy()
    if hit_z.size > 0:
        if op == "paint":
            after_mask[hit_z, hit_y, hit_x] = 1
        else:
            after_mask[hit_z, hit_y, hit_x] = 0

    xor_mask = np.bitwise_xor(before_mask, after_mask)
    added_voxels = int(np.count_nonzero((before_mask == 0) & (after_mask == 1)))
    removed_voxels = int(np.count_nonzero((before_mask == 1) & (after_mask == 0)))
    net_delta = added_voxels - removed_voxels
    voxel_count_after = voxel_count_before + net_delta

    # Cross-check exact voxel count invariant
    actual_after_count = int(np.count_nonzero(after_mask))
    if actual_after_count != voxel_count_after:
        raise AnnotationError(
            "INTERNAL_ERROR",
            f"Voxel count reconciliation failed ({voxel_count_before} + {added_voxels} - {removed_voxels} != {actual_after_count}).",
        )

    vol_mm3_after = voxel_count_after * voxel_volume_mm3
    vol_ml_after = vol_mm3_after / 1000.0

    # Step 4: Clean no-op handling when 0 voxels changed
    if added_voxels == 0 and removed_voxels == 0:
        all_seg_summaries = [
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "logicalMaskSha256": before_logical_sha,
                "objectDigestSha256": before_object_digest,
            },
            *[
                {
                    "segmentId": str(s["segmentId"]),
                    "segmentNumber": int(s["segmentNumber"]),
                    "label": str(s["label"]),
                    "logicalMaskSha256": str(s["logicalMaskSha256"]),
                    "objectDigestSha256": str(s["objectDigestSha256"]),
                }
                for s in other_segments
            ],
        ]
        content_digest = compute_collection_content_digest_sha256(
            regular_grid=canonical_grid,
            segments=all_seg_summaries,
        )
        seg_logical_digest = _compute_segmentation_logical_digest(
            canonical_grid, all_seg_summaries
        )
        non_empty_slices = [
            int(z) for z in np.flatnonzero(np.any(before_mask, axis=(1, 2))).tolist()
        ]
        if emit_stderr is not None:
            emit_stderr(
                f"[spatial-worker] annotation.applyStroke no-op cmd={command_id} seg={seg_id} op={op}"
            )
        return {
            "schemaVersion": SCHEMA_VERSION,
            "status": "ok",
            "changed": False,
            "noChange": True,
            "authoritativeAppliedOnce": True,
            "clientPatchSuperseded": client_patch_superseded,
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
            "beforeObjectDigestSha256": before_object_digest,
            "afterObjectDigestSha256": before_object_digest,
            "changedSlices": [],
            "recomputedSlices": [],
            "encoding": "rle-xor",
            "patchByteLength": 0,
            "rleXorByteLength": 0,
            "bitmapXorByteLength": 0,
            "stagedPatchFileName": None,
            "patchFileSha256": None,
            "updatedSegment": {
                "bboxIjk": before_ckpt_manifest.get("bboxXYZ"),
                "nonEmptySlices": non_empty_slices,
                "nonEmptySliceCount": len(non_empty_slices),
                "sliceDigestsSha256": before_slice_digests,
                "logicalMaskSha256": before_logical_sha,
                "objectDigestSha256": before_object_digest,
                "checkpointIndex": before_ckpt_manifest,
                "stagedCheckpointFileName": None,
                "checkpointFileSha256": None,
                "checkpointFileByteLength": 0,
            },
            "overlapSummary": existing_overlap_summary,
            "contentDigestSha256": content_digest,
            "segmentationLogicalDigestSha256": seg_logical_digest,
        }

    # Step 5: Compute changed Z slices and recompute ONLY changed slice digests!
    changed_slices = [
        int(z) for z in np.flatnonzero(np.any(xor_mask, axis=(1, 2))).tolist()
    ]
    after_slice_digests = list(before_slice_digests)
    for z in changed_slices:
        after_slice_digests[z] = compute_canonical_slice_digest(after_mask[z])
    recomputed_slices = list(changed_slices)

    after_logical_sha = _logical_mask_sha256_from_slice_digests(
        nx, ny, nz, after_slice_digests
    )
    after_object_digest = compute_object_digest_sha256(
        regular_grid=canonical_grid,
        segment_id=seg_id,
        segment_number=seg_num,
        label=seg_label,
        category=target_segment.get("segmentedPropertyCategory"),
        prop_type=target_segment.get("segmentedPropertyType"),
        slice_digests=after_slice_digests,
    )

    # Step 6: Compute tight XOR patch bbox and encode optimal XOR patch (smallest of rle-xor vs bitmap-xor)
    z_occ = np.flatnonzero(xor_mask.any(axis=(1, 2)))
    pz0, pz1 = int(z_occ[0]), int(z_occ[-1]) + 1
    z_slab = xor_mask[pz0:pz1]
    y_occ = np.flatnonzero(z_slab.any(axis=(0, 2)))
    py0, py1 = int(y_occ[0]), int(y_occ[-1]) + 1
    zy_slab = z_slab[:, py0:py1, :]
    x_occ = np.flatnonzero(zy_slab.any(axis=(0, 1)))
    px0, px1 = int(x_occ[0]), int(x_occ[-1]) + 1
    patch_bbox_ijk = [px0, px1, py0, py1, pz0, pz1]

    xor_crop = np.ascontiguousarray(xor_mask[pz0:pz1, py0:py1, px0:px1])
    encoding, patch_bytes, rle_len, bitmap_len = encode_optimal_xor_patch(xor_crop)

    resolved_output_dir.mkdir(parents=True, exist_ok=True)
    staged_patch_name = f"patch_{seg_num}.xor.bin"
    patch_sha = _atomic_write_bytes(resolved_output_dir / staged_patch_name, patch_bytes)

    # Step 7: Encode updated D05 8-slice Zstd checkpoint (reusing incrementally computed logicalMaskSha256)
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

    # Step 8: Incrementally update pairwise overlap summary (only pairs involving targetSegment)
    existing_ov_by_pair: dict[tuple[int, int], dict[str, Any]] = {}
    for entry in existing_overlap_summary:
        nums = entry.get("segmentNumbers")
        if isinstance(nums, (list, tuple)) and len(nums) == 2:
            a, b = int(nums[0]), int(nums[1])
            pair_key = (min(a, b), max(a, b))
            existing_ov_by_pair[pair_key] = entry

    all_seg_meta: list[dict[str, Any]] = [
        {
            "segmentId": seg_id,
            "segmentNumber": seg_num,
            "label": seg_label,
            "voxelCount": voxel_count_after,
            "logicalMaskSha256": after_logical_sha,
            "objectDigestSha256": after_object_digest,
            "isTarget": True,
        },
        *[
            {
                "segmentId": str(s["segmentId"]),
                "segmentNumber": int(s["segmentNumber"]),
                "label": str(s["label"]),
                "voxelCount": int(s["voxelCount"]),
                "logicalMaskSha256": str(s["logicalMaskSha256"]),
                "objectDigestSha256": str(s["objectDigestSha256"]),
                "checkpointIndex": s["checkpointIndex"],
                "checkpointPayloadPath": s.get("checkpointPayloadPath"),
                "isTarget": False,
            }
            for s in other_segments
        ],
    ]
    all_seg_meta.sort(key=lambda item: int(item["segmentNumber"]))

    updated_overlaps: list[dict[str, Any]] = []
    for i, seg_a in enumerate(all_seg_meta):
        for seg_b in all_seg_meta[i + 1 :]:
            na, nb = int(seg_a["segmentNumber"]), int(seg_b["segmentNumber"])
            pair_key = (na, nb)
            if not seg_a["isTarget"] and not seg_b["isTarget"]:
                prev = existing_ov_by_pair.get(pair_key)
                if prev is not None:
                    updated_overlaps.append(prev)
                    continue
                # Fallback if not in existing_overlap_summary (e.g. legacy payload)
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

            other = seg_b if seg_a["isTarget"] else seg_a
            prev = existing_ov_by_pair.get(pair_key)
            if prev is not None:
                prev_ov = int(prev["overlapVoxelCount"])
                other_slices = _read_segment_slices_selective(
                    other["checkpointIndex"],
                    other["checkpointPayloadPath"],
                    changed_slices,
                    allowed_root=allowed_root,
                    allowed_input_root=allowed_input_root,
                )
                delta_ov = 0
                for z in changed_slices:
                    other_plane = other_slices.get(z)
                    if other_plane is None:
                        continue
                    ov_before_z = int(np.count_nonzero((before_mask[z] > 0) & (other_plane > 0)))
                    ov_after_z = int(np.count_nonzero((after_mask[z] > 0) & (other_plane > 0)))
                    delta_ov += ov_after_z - ov_before_z
                ov_count = prev_ov + delta_ov
            else:
                other_full = _decode_segment_full_mask(
                    other["checkpointIndex"],
                    other["checkpointPayloadPath"],
                    allowed_root=allowed_root,
                    allowed_input_root=allowed_input_root,
                )
                ov_count = int(np.count_nonzero((after_mask > 0) & (other_full > 0)))

            ov_mm3 = ov_count * voxel_volume_mm3
            ov_ml = ov_mm3 / 1000.0
            relation = _classify_overlap_relation(
                ov_count,
                int(seg_a["voxelCount"]),
                int(seg_b["voxelCount"]),
            )
            updated_overlaps.append(
                {
                    "segmentIds": [seg_a["segmentId"], seg_b["segmentId"]],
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

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] annotation.applyStroke cmd={command_id} seg={seg_id} op={op} "
            f"added={added_voxels} removed={removed_voxels} encoding={encoding} "
            f"recomputedSlices={recomputed_slices}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "changed": True,
        "noChange": False,
        "authoritativeAppliedOnce": True,
        "clientPatchSuperseded": client_patch_superseded,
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
        "beforeObjectDigestSha256": before_object_digest,
        "afterObjectDigestSha256": after_object_digest,
        "changedSlices": changed_slices,
        "recomputedSlices": recomputed_slices,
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
            "objectDigestSha256": after_object_digest,
            "checkpointIndex": after_ckpt_manifest,
            "stagedCheckpointFileName": staged_ckpt_name,
            "checkpointFileSha256": ckpt_sha,
            "checkpointFileByteLength": ckpt_byte_len,
        },
        "overlapSummary": updated_overlaps,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": seg_logical_digest,
    }


def run_annotation_apply_stroke_operation(
    payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute worker stdio JSONL operation `annotation.applyStroke`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        code = getattr(exc, "code", "INVALID_ARGUMENT")
        message = getattr(exc, "message", "Invalid annotation.applyStroke request payload.")
        details = getattr(exc, "details", None)
        suggestions = getattr(exc, "suggestions", None)
        raise AnnotationError(code, message, details=details, suggestions=suggestions) from exc

    regular_grid = payload.get("regularGrid")
    target_segment = payload.get("targetSegment")
    other_segments = payload.get("otherSegments")
    existing_overlap_summary = payload.get("existingOverlapSummary")
    stroke = payload.get("stroke")
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(regular_grid, dict):
        raise AnnotationError("INVALID_ARGUMENT", "regularGrid must be a JSON object.")
    if not isinstance(target_segment, dict):
        raise AnnotationError("INVALID_ARGUMENT", "targetSegment must be a JSON object.")
    if not isinstance(other_segments, list):
        raise AnnotationError("INVALID_ARGUMENT", "otherSegments must be an array.")
    if not isinstance(existing_overlap_summary, list):
        raise AnnotationError("INVALID_ARGUMENT", "existingOverlapSummary must be an array.")
    if not isinstance(stroke, dict):
        raise AnnotationError("INVALID_ARGUMENT", "stroke must be a JSON object.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise AnnotationError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")
    if allowed_root is not None and (not isinstance(allowed_root, str) or not allowed_root.strip()):
        raise AnnotationError("INVALID_ARGUMENT", "allowedRoot must be a non-empty string when provided.")
    if allowed_input_root is not None and (not isinstance(allowed_input_root, str) or not allowed_input_root.strip()):
        raise AnnotationError("INVALID_ARGUMENT", "allowedInputRoot must be a non-empty string when provided.")
    if allowed_output_root is not None and (not isinstance(allowed_output_root, str) or not allowed_output_root.strip()):
        raise AnnotationError("INVALID_ARGUMENT", "allowedOutputRoot must be a non-empty string when provided.")

    return apply_stroke_operation(
        regular_grid=regular_grid,
        target_segment=target_segment,
        other_segments=other_segments,
        existing_overlap_summary=existing_overlap_summary,
        stroke=stroke,
        output_dir=output_dir,
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
        allowed_output_root=allowed_output_root,
        emit_stderr=emit_stderr,
    )
