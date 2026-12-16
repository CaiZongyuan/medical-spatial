"""Deterministic point-to-point & continuous triangle-mesh surface distance engine (MS-50 / SP-02.c).

Implements Medical Spatial plan §3.4, §8.1–8.3 & Decisions D03, D04, D07, T2:
- `spatial.distancePoint` (interactive worker pool, zero VTK/SimpleITK imports):
  - Exact IEEE-754 double-precision 3D Euclidean distance in patient LPS millimeters.
  - Enforces explicit spatial frame matching (`frameIdA == frameIdB`); rejects unregistered
    or mismatched frames with `SPATIAL_MISMATCH`.
  - Returns exact reproducible LPS endpoints (`pointA`, `pointB`), `deltaLPS`, `midpointLPS`,
    `isCoincident`, precision/error metadata, and an atomically staged JSON report.
- `spatial.distanceSurface` (background worker pool, pre-allocation memory budget):
  - Exact continuous triangle-to-triangle minimum Euclidean distance (`exact-continuous-triangle`)
    over two fixed triangle meshes in patient LPS millimeters using a lossless dual-AABB BVH
    with exact vectorized vertex-triangle (Ericson §5.1.5), edge-edge (Ericson §5.1.9), and
    segment-triangle intersection (Möller-Trumbore) kernels.
  - Finds closest points anywhere on the continuous surface — strictly inside triangle interiors
    (`face-interior`), on edges (`edge`), at vertices (`vertex`), or at surface intersections
    (`distanceMm == 0.0`, `surfacesIntersect == True`).
  - Also supports explicitly declared `vertex-sampled-approx` mode with rigorous mathematical
    upper-bound error guarantee `maxErrorBoundMm = (2/3) * (L_max(meshA) + L_max(meshB))`.
  - Reads `.vtp` (double-precision preferred via lazy VTK import) or `.msbg` v1 (pure NumPy)
    within sandboxed roots, audits empty/non-finite/OOB-index/degenerate meshes explicitly,
    checks chunk/node cancellation boundaries, and atomically stages JSON reports.
"""

from __future__ import annotations

import datetime
import hashlib
import heapq
import json
import math
import os
import pathlib
import struct
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import numpy as np

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
)
from .geometry import SCHEMA_VERSION, check_schema_version
from .spatial_compute import (
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)

ENGINE_VERSION = "0.1.0"

SPATIAL_DISTANCE_POINT_ALGORITHM_ID = "spatial.distance.euclidean-point-lps"
SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION = "1.0.0"

SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID = (
    "spatial.distance.surface-continuous-triangle-bvh"
)
SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID = (
    "spatial.distance.surface-vertex-sampled-approx"
)
SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION = "1.0.0"

SPATIAL_DISTANCE_POINT_TOLERANCE_MM = 1e-6
SPATIAL_DISTANCE_SURFACE_F64_TOLERANCE_MM = 1e-6
SPATIAL_DISTANCE_SURFACE_F32_TOLERANCE_MM = 1e-4

DEGENERATE_TRIANGLE_AREA_EPSILON_MM2 = 1e-12
COINCIDENT_DISTANCE_EPSILON_MM = 1e-12
BARYCENTRIC_FEATURE_EPSILON = 1e-7
INTERSECTION_RESIDUAL_EPSILON_MM = 1e-7

SURFACE_BINARY_MAGIC = b"MSBG"
SURFACE_BINARY_FORMAT_VERSION = 1

STAGED_DISTANCE_REPORT_FILENAME = "spatial-distance-result.json"
MAX_TEST_STEP_DELAY_MS = 2000

BVH_LEAF_SIZE = 32
VERTEX_BVH_LEAF_SIZE = 64
SUPPORTED_APPROX_MODES = frozenset(
    {"exact-continuous-triangle", "vertex-sampled-approx"}
)


class SpatialDistanceError(Exception):
    """Structured path-redacted error for spatial distance computations."""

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
            f"Spatial distance computation failed with {code}.",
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
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(float(value))
    )


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _norm_vec3(vec: np.ndarray | list[float] | tuple[float, float, float]) -> list[float]:
    return [_norm_zero(float(vec[0])), _norm_zero(float(vec[1])), _norm_zero(float(vec[2]))]


def _validate_vec3(raw: Any, field: str) -> np.ndarray:
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"{field} must be a 3-element finite [x, y, z] LPS mm coordinate tuple.",
            details={"reason": "INVALID_POINT_COORDINATES", "field": field},
        )
    vals: list[float] = []
    for idx, item in enumerate(raw):
        if not _is_finite_number(item):
            raise SpatialDistanceError(
                "INVALID_ARGUMENT",
                f"{field}[{idx}] must be a finite number (NaN/Infinity rejected).",
                details={"reason": "NON_FINITE_COORDINATE", "field": field, "axis": idx},
            )
        vals.append(float(item))
    return np.asarray(vals, dtype=np.float64)


def _validate_frame_id(raw: Any, field: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise SpatialDistanceError(
            "SPATIAL_MISMATCH",
            f"{field} is missing or unregistered; distance computation requires an explicit spatial frameId.",
            details={"reason": "UNREGISTERED_REFERENCE_FRAME", "field": field},
            suggestions=[
                "Ensure both measurement targets declare a valid registered patient LPS frameId."
            ],
        )
    return sanitize_public_text(raw.strip(), "frame")


def _resolve_test_step_delay_ms() -> int:
    raw = os.environ.get("MS_SPATIAL_DISTANCE_STEP_DELAY_MS")
    if raw is None or not raw.strip():
        return 0
    try:
        parsed = int(raw.strip())
    except ValueError:
        return 0
    return max(0, min(parsed, MAX_TEST_STEP_DELAY_MS))


def _canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode(
        "utf-8"
    )


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def estimate_surface_distance_memory_bytes(
    vertex_count_a: int,
    triangle_count_a: int,
    vertex_count_b: int,
    triangle_count_b: int,
) -> int:
    """Estimate peak working-set bytes for loading two triangle meshes + BVH trees BEFORE allocation."""
    v_total = max(0, int(vertex_count_a)) + max(0, int(vertex_count_b))
    t_total = max(0, int(triangle_count_a)) + max(0, int(triangle_count_b))
    # Vertices f64 (24B) + temp copy/normals (40B) = ~64B/vertex
    # Indices u32 (12B) + tri AABBs f64 (48B) + centroids (24B) + BVH nodes/order (~108B) = ~192B/tri
    estimated = v_total * 64 + t_total * 192 + 262_144
    return max(262_144, int(estimated))


def _check_memory_budget_or_raise(
    estimated_bytes: int,
    raw_limits: Any,
    *,
    context_label: str,
    extra_details: dict[str, Any] | None = None,
) -> None:
    budget_bytes, reserved_bytes, available_heavy, _ = resolve_worker_memory_budget(
        raw_limits
    )
    if estimated_bytes > available_heavy:
        raise SpatialDistanceError(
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
                "Use decimated surfaces (spatial.reconstruct with decimationTargetReduction) or crop the region of interest.",
            ],
        )


def _classify_barycentric_feature(bary: np.ndarray) -> str:
    """Classify a point on a triangle by its non-negative barycentric coordinates."""
    nz = int(np.count_nonzero(bary > BARYCENTRIC_FEATURE_EPSILON))
    if nz <= 1:
        return "vertex"
    if nz == 2:
        return "edge"
    return "face-interior"


def _normalize_barycentric(bary: np.ndarray) -> list[float]:
    clamped = np.clip(np.asarray(bary, dtype=np.float64), 0.0, 1.0)
    total = float(np.sum(clamped))
    if total > 0.0:
        clamped = clamped / total
    return [_norm_zero(float(clamped[0])), _norm_zero(float(clamped[1])), _norm_zero(float(clamped[2]))]


# --- Mesh Loading & Geometry Audits ---


def _load_msbg_mesh(
    path: pathlib.Path, *, side: str
) -> tuple[np.ndarray, np.ndarray, int]:
    """Read an MSBG v1 binary mesh into (vertices_f64 [N, 3], triangles_u32 [M, 3], precision_bits)."""
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"Unable to read MSBG binary geometry for {side} ({type(exc).__name__}).",
            details={"reason": "MESH_READ_FAILED", "meshSide": side},
        ) from exc

    if len(raw) < 24:
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"MSBG binary geometry for {side} is truncated (header < 24 bytes).",
            details={"reason": "CORRUPT_MSBG_HEADER", "meshSide": side},
        )

    magic = raw[:4]
    if magic != SURFACE_BINARY_MAGIC:
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"MSBG binary geometry for {side} has invalid magic bytes.",
            details={"reason": "INVALID_MSBG_MAGIC", "meshSide": side},
        )

    version, vertex_count, triangle_count, _flags, _reserved = struct.unpack(
        "<5I", raw[4:24]
    )
    if version != SURFACE_BINARY_FORMAT_VERSION:
        raise SpatialDistanceError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported MSBG binary version {version} for {side}.",
            details={"reason": "UNSUPPORTED_MSBG_VERSION", "meshSide": side, "version": version},
        )

    expected_bytes = 24 + vertex_count * 12 + vertex_count * 12 + triangle_count * 12
    if len(raw) != expected_bytes:
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"MSBG binary geometry byteLength mismatch for {side} (expected {expected_bytes}, got {len(raw)}).",
            details={
                "reason": "CORRUPT_MSBG_LENGTH",
                "meshSide": side,
                "expectedByteLength": expected_bytes,
                "actualByteLength": len(raw),
            },
        )

    v_end = 24 + vertex_count * 12
    n_end = v_end + vertex_count * 12
    verts_f32 = np.frombuffer(raw, dtype="<f4", count=vertex_count * 3, offset=24).reshape(
        (vertex_count, 3)
    )
    tris_u32 = np.frombuffer(raw, dtype="<u4", count=triangle_count * 3, offset=n_end).reshape(
        (triangle_count, 3)
    )
    return (
        np.ascontiguousarray(verts_f32, dtype=np.float64),
        np.ascontiguousarray(tris_u32, dtype=np.uint32),
        32,
    )


def _load_vtp_mesh(
    path: pathlib.Path, *, side: str
) -> tuple[np.ndarray, np.ndarray, int, str]:
    """Read a VTK XML PolyData (.vtp) surface into (vertices_f64 [N, 3], triangles_u32 [M, 3], precision_bits, vtk_version)."""
    import vtk
    from vtkmodules.util import numpy_support

    vtk_version = str(vtk.vtkVersion.GetVTKVersion())
    reader = vtk.vtkXMLPolyDataReader()
    reader.SetFileName(str(path))
    reader.Update()
    poly = reader.GetOutput()
    if poly is None:
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"VTK failed to parse VTP surface mesh for {side}.",
            details={"reason": "CORRUPT_VTP_FILE", "meshSide": side},
        )

    vtk_pts = poly.GetPoints()
    if vtk_pts is None or vtk_pts.GetNumberOfPoints() == 0:
        return (
            np.zeros((0, 3), dtype=np.float64),
            np.zeros((0, 3), dtype=np.uint32),
            64,
            vtk_version,
        )

    raw_pts_arr = numpy_support.vtk_to_numpy(vtk_pts.GetData())
    precision_bits = 64 if raw_pts_arr.dtype == np.float64 else 32
    verts_f64 = np.ascontiguousarray(raw_pts_arr, dtype=np.float64).reshape((-1, 3))

    polys = poly.GetPolys()
    if polys is None or polys.GetNumberOfCells() == 0:
        return verts_f64, np.zeros((0, 3), dtype=np.uint32), precision_bits, vtk_version

    conn = numpy_support.vtk_to_numpy(polys.GetConnectivityArray())
    offsets = numpy_support.vtk_to_numpy(polys.GetOffsetsArray())
    counts = np.diff(offsets)
    if counts.size == 0:
        return verts_f64, np.zeros((0, 3), dtype=np.uint32), precision_bits, vtk_version

    if np.any(counts != 3):
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"Surface mesh {side} contains non-triangle polygon cells; triangulate the surface before measuring distance.",
            details={
                "reason": "NON_TRIANGLE_MESH_CELLS",
                "meshSide": side,
                "nonTriangleCellCount": int(np.count_nonzero(counts != 3)),
            },
            suggestions=[
                "Triangulate the mesh (e.g. via spatial.reconstruct) so all surface faces are triangles."
            ],
        )

    if np.any(conn < 0):
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"Surface mesh {side} contains negative vertex indices.",
            details={"reason": "DEGENERATE_MESH_INVALID_INDICES", "meshSide": side},
        )

    tris_u32 = np.ascontiguousarray(conn, dtype=np.uint32).reshape((-1, 3))
    return verts_f64, tris_u32, precision_bits, vtk_version


def audit_triangle_mesh(
    vertices: np.ndarray,
    triangles: np.ndarray,
    *,
    side: str,
) -> float:
    """Audit a triangle mesh for emptiness, non-finite vertices, invalid indices, and degenerate triangles.

    Returns the exact maximum triangle edge length in mm across the mesh.
    """
    verts = np.asarray(vertices, dtype=np.float64)
    tris = np.asarray(triangles, dtype=np.int64)

    if verts.ndim != 2 or verts.shape[1] != 3 or tris.ndim != 2 or tris.shape[1] != 3:
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"Surface mesh {side} must provide [N, 3] vertices and [M, 3] triangle indices.",
            details={"reason": "INVALID_MESH_SHAPE", "meshSide": side},
        )

    v_count = int(verts.shape[0])
    t_count = int(tris.shape[0])
    if v_count == 0 or t_count == 0:
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"Surface mesh {side} is empty (vertexCount={v_count}, triangleCount={t_count}); minimum surface distance is undefined for an empty object.",
            details={
                "reason": "EMPTY_SURFACE_MESH",
                "meshSide": side,
                "vertexCount": v_count,
                "triangleCount": t_count,
            },
            suggestions=[
                "Verify the source segmentation segment is non-empty and reconstruct a valid surface mesh before measuring distance."
            ],
        )

    non_finite_mask = ~np.all(np.isfinite(verts), axis=1)
    if np.any(non_finite_mask):
        bad_count = int(np.count_nonzero(non_finite_mask))
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"Surface mesh {side} is degenerate: {bad_count} vertex/vertices contain NaN or Infinity coordinates.",
            details={
                "reason": "DEGENERATE_MESH_NON_FINITE_VERTICES",
                "meshSide": side,
                "nonFiniteVertexCount": bad_count,
                "vertexCount": v_count,
            },
            suggestions=[
                "Re-reconstruct or clean the surface mesh so every vertex coordinate is finite in LPS mm."
            ],
        )

    oob_mask = (tris < 0) | (tris >= v_count)
    if np.any(oob_mask):
        bad_idx_count = int(np.count_nonzero(oob_mask))
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"Surface mesh {side} is degenerate/corrupt: {bad_idx_count} triangle vertex index reference(s) fall outside [0, {v_count}).",
            details={
                "reason": "DEGENERATE_MESH_INVALID_INDICES",
                "meshSide": side,
                "invalidIndexCount": bad_idx_count,
                "vertexCount": v_count,
                "triangleCount": t_count,
            },
            suggestions=[
                "Verify mesh integrity or re-reconstruct the surface via spatial.reconstruct."
            ],
        )

    i0 = tris[:, 0]
    i1 = tris[:, 1]
    i2 = tris[:, 2]
    dup = (i0 == i1) | (i1 == i2) | (i0 == i2)

    v0 = verts[i0]
    v1 = verts[i1]
    v2 = verts[i2]
    e01 = v1 - v0
    e02 = v2 - v0
    e12 = v2 - v1

    cross = np.cross(e01, e02)
    area = 0.5 * np.linalg.norm(cross, axis=1)
    degen_mask = dup | (area <= DEGENERATE_TRIANGLE_AREA_EPSILON_MM2) | ~np.isfinite(area)
    if np.any(degen_mask):
        degen_count = int(np.count_nonzero(degen_mask))
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            (
                f"Surface mesh {side} is degenerate: {degen_count} of {t_count} triangle(s) "
                f"have duplicate vertices or area <= {DEGENERATE_TRIANGLE_AREA_EPSILON_MM2} mm^2."
            ),
            details={
                "reason": "DEGENERATE_MESH_TRIANGLES",
                "meshSide": side,
                "degenerateTriangleCount": degen_count,
                "totalTriangleCount": t_count,
                "areaEpsilonMm2": DEGENERATE_TRIANGLE_AREA_EPSILON_MM2,
            },
            suggestions=[
                "Clean degenerate/zero-area triangles or re-reconstruct the mesh via spatial.reconstruct."
            ],
        )

    max_e01 = float(np.max(np.einsum("ij,ij->i", e01, e01)))
    max_e02 = float(np.max(np.einsum("ij,ij->i", e02, e02)))
    max_e12 = float(np.max(np.einsum("ij,ij->i", e12, e12)))
    return float(math.sqrt(max(0.0, max_e01, max_e02, max_e12)))


# --- Vectorized Exact Continuous Geometry Kernels ---


def _aabb_to_aabb_dist_sq(
    min_a: np.ndarray,
    max_a: np.ndarray,
    min_b: np.ndarray,
    max_b: np.ndarray,
) -> float:
    dx = 0.0
    if max_a[0] < min_b[0]:
        dx = float(min_b[0] - max_a[0])
    elif max_b[0] < min_a[0]:
        dx = float(min_a[0] - max_b[0])

    dy = 0.0
    if max_a[1] < min_b[1]:
        dy = float(min_b[1] - max_a[1])
    elif max_b[1] < min_a[1]:
        dy = float(min_a[1] - max_b[1])

    dz = 0.0
    if max_a[2] < min_b[2]:
        dz = float(min_b[2] - max_a[2])
    elif max_b[2] < min_a[2]:
        dz = float(min_a[2] - max_b[2])

    return dx * dx + dy * dy + dz * dz


def _aabb_array_to_single_aabb_dist_sq(
    mins: np.ndarray,
    maxs: np.ndarray,
    target_min: np.ndarray,
    target_max: np.ndarray,
) -> np.ndarray:
    d_lo = np.maximum(0.0, target_min[None, :] - maxs)
    d_hi = np.maximum(0.0, mins - target_max[None, :])
    d = np.maximum(d_lo, d_hi)
    return np.einsum("ij,ij->i", d, d)


def _closest_point_on_triangle_batch(
    P: np.ndarray,
    A: np.ndarray,
    B: np.ndarray,
    C: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Exact Ericson §5.1.5 vectorized closest point on triangle (A, B, C) to point P.

    Returns (Q [K, 3], bary [K, 3], dist_sq [K]).
    """
    K = P.shape[0]
    ab = B - A
    ac = C - A
    ap = P - A

    d1 = np.einsum("ij,ij->i", ab, ap)
    d2 = np.einsum("ij,ij->i", ac, ap)

    bp = P - B
    d3 = np.einsum("ij,ij->i", ab, bp)
    d4 = np.einsum("ij,ij->i", ac, bp)

    cp = P - C
    d5 = np.einsum("ij,ij->i", ab, cp)
    d6 = np.einsum("ij,ij->i", ac, cp)

    vc = d1 * d4 - d3 * d2
    vb = d5 * d2 - d1 * d6
    va = d3 * d6 - d5 * d4

    # Default to face interior (region 7)
    denom_face = va + vb + vc
    safe_denom_face = np.where(np.abs(denom_face) > 1e-30, denom_face, 1.0)
    v_face = vb / safe_denom_face
    w_face = vc / safe_denom_face
    u_face = 1.0 - v_face - w_face

    u = u_face
    v = v_face
    w = w_face

    # Region 6: Edge BC
    m_bc = (va <= 0.0) & ((d4 - d3) >= 0.0) & ((d5 - d6) >= 0.0)
    bc_den = (d4 - d3) + (d5 - d6)
    bc_t = np.clip(
        np.where(bc_den > 1e-30, (d4 - d3) / np.where(bc_den > 1e-30, bc_den, 1.0), 0.0),
        0.0,
        1.0,
    )
    u = np.where(m_bc, 0.0, u)
    v = np.where(m_bc, 1.0 - bc_t, v)
    w = np.where(m_bc, bc_t, w)

    # Region 5: Edge AC
    m_ac = (vb <= 0.0) & (d2 >= 0.0) & (d6 <= 0.0)
    ac_den = d2 - d6
    ac_w = np.clip(
        np.where(ac_den > 1e-30, d2 / np.where(ac_den > 1e-30, ac_den, 1.0), 0.0),
        0.0,
        1.0,
    )
    u = np.where(m_ac, 1.0 - ac_w, u)
    v = np.where(m_ac, 0.0, v)
    w = np.where(m_ac, ac_w, w)

    # Region 4: Vertex C
    m_c = (d6 >= 0.0) & (d5 <= d6)
    u = np.where(m_c, 0.0, u)
    v = np.where(m_c, 0.0, v)
    w = np.where(m_c, 1.0, w)

    # Region 3: Edge AB
    m_ab = (vc <= 0.0) & (d1 >= 0.0) & (d3 <= 0.0)
    ab_den = d1 - d3
    ab_v = np.clip(
        np.where(ab_den > 1e-30, d1 / np.where(ab_den > 1e-30, ab_den, 1.0), 0.0),
        0.0,
        1.0,
    )
    u = np.where(m_ab, 1.0 - ab_v, u)
    v = np.where(m_ab, ab_v, v)
    w = np.where(m_ab, 0.0, w)

    # Region 2: Vertex B
    m_b = (d3 >= 0.0) & (d4 <= d3)
    u = np.where(m_b, 0.0, u)
    v = np.where(m_b, 1.0, v)
    w = np.where(m_b, 0.0, w)

    # Region 1: Vertex A (highest precedence)
    m_a = (d1 <= 0.0) & (d2 <= 0.0)
    u = np.where(m_a, 1.0, u)
    v = np.where(m_a, 0.0, v)
    w = np.where(m_a, 0.0, w)

    bary = np.empty((K, 3), dtype=np.float64)
    bary[:, 0] = u
    bary[:, 1] = v
    bary[:, 2] = w

    Q = u[:, None] * A + v[:, None] * B + w[:, None] * C
    diff = Q - P
    dist_sq = np.einsum("ij,ij->i", diff, diff)
    return Q, bary, dist_sq


def _closest_points_segment_segment_batch(
    P1: np.ndarray,
    Q1: np.ndarray,
    P2: np.ndarray,
    Q2: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Exact Ericson §5.1.9 vectorized closest points between segments P1-Q1 and P2-Q2.

    Returns (C1 [K, 3], C2 [K, 3], s [K], t [K], dist_sq [K]).
    """
    d1 = Q1 - P1
    d2 = Q2 - P2
    r = P1 - P2

    a = np.einsum("ij,ij->i", d1, d1)
    e = np.einsum("ij,ij->i", d2, d2)
    f = np.einsum("ij,ij->i", d2, r)
    c = np.einsum("ij,ij->i", d1, r)
    b = np.einsum("ij,ij->i", d1, d2)

    eps = 1e-24
    denom = a * e - b * b

    safe_a = np.where(a > eps, a, 1.0)
    safe_e = np.where(e > eps, e, 1.0)
    safe_denom = np.where(denom > eps, denom, 1.0)

    # Non-degenerate default
    s = np.where(denom > eps, np.clip((b * f - c * e) / safe_denom, 0.0, 1.0), 0.0)
    t_nom = b * s + f

    t = np.where(
        t_nom < 0.0,
        0.0,
        np.where(t_nom > e, 1.0, t_nom / safe_e),
    )
    s = np.where(
        t_nom < 0.0,
        np.clip(-c / safe_a, 0.0, 1.0),
        np.where(t_nom > e, np.clip((b - c) / safe_a, 0.0, 1.0), s),
    )

    # Handle degenerate zero-length segment cases explicitly
    both_degen = (a <= eps) & (e <= eps)
    first_degen = (a <= eps) & (e > eps)
    second_degen = (a > eps) & (e <= eps)

    s = np.where(both_degen | first_degen, 0.0, s)
    t = np.where(both_degen | second_degen, 0.0, t)
    t = np.where(first_degen, np.clip(f / safe_e, 0.0, 1.0), t)
    s = np.where(second_degen, np.clip(-c / safe_a, 0.0, 1.0), s)

    C1 = P1 + s[:, None] * d1
    C2 = P2 + t[:, None] * d2
    diff = C1 - C2
    dist_sq = np.einsum("ij,ij->i", diff, diff)
    return C1, C2, s, t, dist_sq


def _segment_triangle_intersect_batch(
    P: np.ndarray,
    Q: np.ndarray,
    A: np.ndarray,
    B: np.ndarray,
    C: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized Möller-Trumbore intersection test between segment P-Q and triangle (A, B, C).

    Returns (hit [K] bool, X [K, 3], seg_t [K], tri_bary [K, 3]).
    """
    K = P.shape[0]
    seg_dir = Q - P
    e1 = B - A
    e2 = C - A

    h = np.cross(seg_dir, e2)
    det = np.einsum("ij,ij->i", e1, h)
    valid = np.abs(det) > 1e-15
    safe_det = np.where(valid, det, 1.0)
    inv_det = np.where(valid, 1.0 / safe_det, 0.0)

    s = P - A
    u = inv_det * np.einsum("ij,ij->i", s, h)
    q = np.cross(s, e1)
    v = inv_det * np.einsum("ij,ij->i", seg_dir, q)
    t = inv_det * np.einsum("ij,ij->i", e2, q)

    eps = 1e-9
    hit = (
        valid
        & (u >= -eps)
        & (v >= -eps)
        & (u + v <= 1.0 + eps)
        & (t >= -eps)
        & (t <= 1.0 + eps)
    )

    t_clamped = np.clip(t, 0.0, 1.0)
    u_clamped = np.clip(u, 0.0, 1.0)
    v_clamped = np.clip(v, 0.0, 1.0)
    w_clamped = np.clip(1.0 - u_clamped - v_clamped, 0.0, 1.0)
    bary_sum = w_clamped + u_clamped + v_clamped
    safe_sum = np.where(bary_sum > 0.0, bary_sum, 1.0)
    w_norm = w_clamped / safe_sum
    u_norm = u_clamped / safe_sum
    v_norm = v_clamped / safe_sum

    pt_seg = P + t_clamped[:, None] * seg_dir
    pt_tri = w_norm[:, None] * A + u_norm[:, None] * B + v_norm[:, None] * C
    residual = np.linalg.norm(pt_seg - pt_tri, axis=1)
    hit = hit & (residual <= INTERSECTION_RESIDUAL_EPSILON_MM)

    bary = np.empty((K, 3), dtype=np.float64)
    bary[:, 0] = w_norm
    bary[:, 1] = u_norm
    bary[:, 2] = v_norm
    X = 0.5 * (pt_seg + pt_tri)
    return hit, X, t_clamped, bary


def _edge_param_to_bary(v_start: int, v_end: int, param: np.ndarray) -> np.ndarray:
    K = param.shape[0]
    bary = np.zeros((K, 3), dtype=np.float64)
    bary[:, v_start] = 1.0 - param
    bary[:, v_end] = param
    return bary


def _triangle_triangle_closest_batch(
    A0: np.ndarray,
    A1: np.ndarray,
    A2: np.ndarray,
    B0: np.ndarray,
    B1: np.ndarray,
    B2: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Compute exact continuous closest point pair between K pairs of 3D triangles.

    Exhaustively evaluates:
    1. All 6 vertex-to-triangle closest pairs (3 of A->B, 3 of B->A)
    2. All 9 edge-to-edge closest pairs (3 edges of A x 3 edges of B)
    3. All 6 edge-to-triangle transverse intersections (3 edges of A vs B, 3 edges of B vs A)

    Returns (best_dist_sq [K], best_pA [K, 3], best_pB [K, 3], best_baryA [K, 3], best_baryB [K, 3]).
    """
    K = A0.shape[0]
    best_dist_sq = np.full((K,), np.inf, dtype=np.float64)
    best_pA = np.zeros((K, 3), dtype=np.float64)
    best_pB = np.zeros((K, 3), dtype=np.float64)
    best_baryA = np.zeros((K, 3), dtype=np.float64)
    best_baryB = np.zeros((K, 3), dtype=np.float64)

    def _update(
        cand_dist_sq: np.ndarray,
        cand_pA: np.ndarray,
        cand_pB: np.ndarray,
        cand_baryA: np.ndarray,
        cand_baryB: np.ndarray,
    ) -> None:
        nonlocal best_dist_sq, best_pA, best_pB, best_baryA, best_baryB
        better = cand_dist_sq < best_dist_sq
        if not np.any(better):
            return
        best_dist_sq = np.where(better, cand_dist_sq, best_dist_sq)
        m3 = better[:, None]
        best_pA = np.where(m3, cand_pA, best_pA)
        best_pB = np.where(m3, cand_pB, best_pB)
        best_baryA = np.where(m3, cand_baryA, best_baryA)
        best_baryB = np.where(m3, cand_baryB, best_baryB)

    verts_A = (A0, A1, A2)
    verts_B = (B0, B1, B2)

    # 1a. Vertices of A -> Triangle B
    for idx_a, vA in enumerate(verts_A):
        qB, baryB, d2 = _closest_point_on_triangle_batch(vA, B0, B1, B2)
        baryA = np.zeros((K, 3), dtype=np.float64)
        baryA[:, idx_a] = 1.0
        _update(d2, vA, qB, baryA, baryB)

    # 1b. Vertices of B -> Triangle A
    for idx_b, vB in enumerate(verts_B):
        qA, baryA, d2 = _closest_point_on_triangle_batch(vB, A0, A1, A2)
        baryB = np.zeros((K, 3), dtype=np.float64)
        baryB[:, idx_b] = 1.0
        _update(d2, qA, vB, baryA, baryB)

    # 2. All 9 Edge-to-Edge pairs
    edges = ((0, 1), (1, 2), (2, 0))
    for a_i, a_j in edges:
        for b_i, b_j in edges:
            cA, cB, s, t, d2 = _closest_points_segment_segment_batch(
                verts_A[a_i], verts_A[a_j], verts_B[b_i], verts_B[b_j]
            )
            baryA = _edge_param_to_bary(a_i, a_j, s)
            baryB = _edge_param_to_bary(b_i, b_j, t)
            _update(d2, cA, cB, baryA, baryB)

    # 3. Transverse Edge-Triangle Intersections (only needed where best_dist_sq > 0)
    if np.any(best_dist_sq > 0.0):
        for a_i, a_j in edges:
            hit, X, seg_t, baryB = _segment_triangle_intersect_batch(
                verts_A[a_i], verts_A[a_j], B0, B1, B2
            )
            if np.any(hit):
                d2 = np.where(hit, 0.0, np.inf)
                baryA = _edge_param_to_bary(a_i, a_j, seg_t)
                _update(d2, X, X, baryA, baryB)

    if np.any(best_dist_sq > 0.0):
        for b_i, b_j in edges:
            hit, X, seg_t, baryA = _segment_triangle_intersect_batch(
                verts_B[b_i], verts_B[b_j], A0, A1, A2
            )
            if np.any(hit):
                d2 = np.where(hit, 0.0, np.inf)
                baryB = _edge_param_to_bary(b_i, b_j, seg_t)
                _update(d2, X, X, baryA, baryB)

    return best_dist_sq, best_pA, best_pB, best_baryA, best_baryB


# --- Compact Binary AABB-BVH for Exact Global Minimum Distance ---


@dataclass
class _BvhNode:
    bbox_min: np.ndarray
    bbox_max: np.ndarray
    extent_sq: float
    left: int  # -1 if leaf
    right: int  # -1 if leaf
    start: int  # index into ordered item array (if leaf)
    count: int  # number of items (if leaf)


@dataclass
class _TriangleBvh:
    nodes: list[_BvhNode]
    order: np.ndarray  # permutation of filtered indices
    orig_tri_indices: np.ndarray  # original triangle index for each ordered entry
    v0: np.ndarray  # [N, 3] ordered
    v1: np.ndarray
    v2: np.ndarray
    tri_min: np.ndarray  # [N, 3] ordered
    tri_max: np.ndarray  # [N, 3] ordered


def _build_triangle_bvh(
    verts: np.ndarray,
    tris: np.ndarray,
    orig_indices: np.ndarray,
    tri_min: np.ndarray,
    tri_max: np.ndarray,
    *,
    leaf_size: int = BVH_LEAF_SIZE,
    is_cancelled: Callable[[], bool] | None = None,
) -> _TriangleBvh:
    n = int(tris.shape[0])
    centroids = 0.5 * (tri_min + tri_max)
    order = np.arange(n, dtype=np.int64)
    nodes: list[_BvhNode] = []
    build_steps = 0

    def _build_recursive(start: int, end: int) -> int:
        nonlocal build_steps
        build_steps += 1
        if is_cancelled is not None and (build_steps & 0xFF) == 0 and is_cancelled():
            raise SpatialDistanceError(
                "CANCELLED",
                "spatial.distance was cancelled while building surface BVH.",
                details={"reason": "CANCELLED_DURING_BVH_BUILD"},
                retryable=False,
            )

        idx_slice = order[start:end]
        bmin = np.min(tri_min[idx_slice], axis=0)
        bmax = np.max(tri_max[idx_slice], axis=0)
        ext = bmax - bmin
        extent_sq = float(ext[0] * ext[0] + ext[1] * ext[1] + ext[2] * ext[2])
        count = end - start

        node_id = len(nodes)
        if count <= leaf_size:
            nodes.append(
                _BvhNode(
                    bbox_min=bmin,
                    bbox_max=bmax,
                    extent_sq=extent_sq,
                    left=-1,
                    right=-1,
                    start=start,
                    count=count,
                )
            )
            return node_id

        # Split along longest centroid span axis at median
        c_slice = centroids[idx_slice]
        c_span = np.max(c_slice, axis=0) - np.min(c_slice, axis=0)
        axis = int(np.argmax(c_span))
        mid = count // 2
        if float(c_span[axis]) > 0.0:
            part = np.argpartition(c_slice[:, axis], mid)
            order[start:end] = idx_slice[part]

        nodes.append(
            _BvhNode(
                bbox_min=bmin,
                bbox_max=bmax,
                extent_sq=extent_sq,
                left=-1,
                right=-1,
                start=0,
                count=0,
            )
        )
        left_id = _build_recursive(start, start + mid)
        right_id = _build_recursive(start + mid, end)
        nodes[node_id].left = left_id
        nodes[node_id].right = right_id
        return node_id

    _build_recursive(0, n)

    ord_tris = tris[order]
    return _TriangleBvh(
        nodes=nodes,
        order=order,
        orig_tri_indices=orig_indices[order],
        v0=np.ascontiguousarray(verts[ord_tris[:, 0]], dtype=np.float64),
        v1=np.ascontiguousarray(verts[ord_tris[:, 1]], dtype=np.float64),
        v2=np.ascontiguousarray(verts[ord_tris[:, 2]], dtype=np.float64),
        tri_min=np.ascontiguousarray(tri_min[order], dtype=np.float64),
        tri_max=np.ascontiguousarray(tri_max[order], dtype=np.float64),
    )


def _compute_exact_continuous_surface_distance(
    verts_a: np.ndarray,
    tris_a: np.ndarray,
    verts_b: np.ndarray,
    tris_b: np.ndarray,
    *,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Compute exact continuous minimum Euclidean distance between two validated triangle meshes."""
    t_a_count = int(tris_a.shape[0])
    t_b_count = int(tris_b.shape[0])

    # Precompute per-triangle AABBs
    a0_all = verts_a[tris_a[:, 0]]
    a1_all = verts_a[tris_a[:, 1]]
    a2_all = verts_a[tris_a[:, 2]]
    tri_min_a = np.minimum(np.minimum(a0_all, a1_all), a2_all)
    tri_max_a = np.maximum(np.maximum(a0_all, a1_all), a2_all)

    b0_all = verts_b[tris_b[:, 0]]
    b1_all = verts_b[tris_b[:, 1]]
    b2_all = verts_b[tris_b[:, 2]]
    tri_min_b = np.minimum(np.minimum(b0_all, b1_all), b2_all)
    tri_max_b = np.maximum(np.maximum(b0_all, b1_all), b2_all)

    # Seed tight initial upper bound via coarse centroid-pair sampling + exact triangle kernel
    sample_a_idx = (
        np.arange(t_a_count, dtype=np.int64)
        if t_a_count <= 128
        else np.linspace(0, t_a_count - 1, 128, dtype=np.int64)
    )
    sample_b_idx = (
        np.arange(t_b_count, dtype=np.int64)
        if t_b_count <= 128
        else np.linspace(0, t_b_count - 1, 128, dtype=np.int64)
    )
    cent_a_s = 0.5 * (tri_min_a[sample_a_idx] + tri_max_a[sample_a_idx])
    cent_b_s = 0.5 * (tri_min_b[sample_b_idx] + tri_max_b[sample_b_idx])
    diff_s = cent_a_s[:, None, :] - cent_b_s[None, :, :]
    d2_s = np.einsum("ijk,ijk->ij", diff_s, diff_s)
    flat_order = np.argsort(d2_s.ravel())[: min(16, d2_s.size)]
    sa_pairs, sb_pairs = np.unravel_index(flat_order, d2_s.shape)
    seed_ia = sample_a_idx[sa_pairs]
    seed_ib = sample_b_idx[sb_pairs]

    seed_d2, seed_pA, seed_pB, seed_bA, seed_bB = _triangle_triangle_closest_batch(
        a0_all[seed_ia],
        a1_all[seed_ia],
        a2_all[seed_ia],
        b0_all[seed_ib],
        b1_all[seed_ib],
        b2_all[seed_ib],
    )
    best_seed_idx = int(np.argmin(seed_d2))
    best_dist_sq = float(seed_d2[best_seed_idx])
    best_pA = seed_pA[best_seed_idx].copy()
    best_pB = seed_pB[best_seed_idx].copy()
    best_baryA = seed_bA[best_seed_idx].copy()
    best_baryB = seed_bB[best_seed_idx].copy()
    best_triA = int(seed_ia[best_seed_idx])
    best_triB = int(seed_ib[best_seed_idx])

    # Lossless AABB pre-filtering against realized upper bound best_dist_sq
    # (Any triangle whose AABB is strictly farther than best_dist_sq from the opposing mesh's
    #  bounding box cannot achieve a smaller distance.)
    if best_dist_sq > 0.0:
        global_min_b = np.min(tri_min_b, axis=0)
        global_max_b = np.max(tri_max_b, axis=0)
        lb_a = _aabb_array_to_single_aabb_dist_sq(
            tri_min_a, tri_max_a, global_min_b, global_max_b
        )
        keep_a = np.nonzero(lb_a <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12)[0]
        if keep_a.size == 0:
            keep_a = np.array([best_triA], dtype=np.int64)

        reduced_min_a = np.min(tri_min_a[keep_a], axis=0)
        reduced_max_a = np.max(tri_max_a[keep_a], axis=0)
        lb_b = _aabb_array_to_single_aabb_dist_sq(
            tri_min_b, tri_max_b, reduced_min_a, reduced_max_a
        )
        keep_b = np.nonzero(lb_b <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12)[0]
        if keep_b.size == 0:
            keep_b = np.array([best_triB], dtype=np.int64)
    else:
        keep_a = np.array([best_triA], dtype=np.int64)
        keep_b = np.array([best_triB], dtype=np.int64)

    if is_cancelled is not None and is_cancelled():
        raise SpatialDistanceError(
            "CANCELLED",
            "spatial.distance was cancelled before BVH traversal.",
            details={"reason": "CANCELLED_BEFORE_TRAVERSAL"},
            retryable=False,
        )

    # Only run full BVH if we haven't already found an exact 0-distance intersection
    if best_dist_sq > 0.0:
        bvh_a = _build_triangle_bvh(
            verts_a,
            tris_a[keep_a],
            keep_a,
            tri_min_a[keep_a],
            tri_max_a[keep_a],
            is_cancelled=is_cancelled,
        )
        bvh_b = _build_triangle_bvh(
            verts_b,
            tris_b[keep_b],
            keep_b,
            tri_min_b[keep_b],
            tri_max_b[keep_b],
            is_cancelled=is_cancelled,
        )

        root_lb = _aabb_to_aabb_dist_sq(
            bvh_a.nodes[0].bbox_min,
            bvh_a.nodes[0].bbox_max,
            bvh_b.nodes[0].bbox_min,
            bvh_b.nodes[0].bbox_max,
        )
        heap: list[tuple[float, int, int, int]] = [(root_lb, 0, 0, 0)]
        tie_counter = 1
        pops = 0

        while heap:
            pops += 1
            if is_cancelled is not None and (pops & 0xFF) == 0 and is_cancelled():
                raise SpatialDistanceError(
                    "CANCELLED",
                    "spatial.distance was cancelled during dual-BVH traversal.",
                    details={"reason": "CANCELLED_DURING_TRAVERSAL"},
                    retryable=False,
                )

            lb_sq, _tie, idx_a, idx_b = heapq.heappop(heap)
            if lb_sq > best_dist_sq + best_dist_sq * 1e-12 + 1e-12:
                break

            node_a = bvh_a.nodes[idx_a]
            node_b = bvh_b.nodes[idx_b]
            a_is_leaf = node_a.left < 0
            b_is_leaf = node_b.left < 0

            if a_is_leaf and b_is_leaf:
                sa = node_a.start
                ea = sa + node_a.count
                sb = node_b.start
                eb = sb + node_b.count

                # Vectorized pairwise triangle AABB pruning inside leaf pair
                d_lo = np.maximum(
                    0.0, bvh_b.tri_min[sb:eb][None, :, :] - bvh_a.tri_max[sa:ea][:, None, :]
                )
                d_hi = np.maximum(
                    0.0, bvh_a.tri_min[sa:ea][:, None, :] - bvh_b.tri_max[sb:eb][None, :, :]
                )
                d_pair = np.maximum(d_lo, d_hi)
                pair_lb = np.einsum("ijk,ijk->ij", d_pair, d_pair)
                loc_a, loc_b = np.nonzero(
                    pair_lb <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12
                )
                if loc_a.size == 0:
                    continue

                ga = sa + loc_a
                gb = sb + loc_b
                d2, pA, pB, bA, bB = _triangle_triangle_closest_batch(
                    bvh_a.v0[ga],
                    bvh_a.v1[ga],
                    bvh_a.v2[ga],
                    bvh_b.v0[gb],
                    bvh_b.v1[gb],
                    bvh_b.v2[gb],
                )
                min_pos = int(np.argmin(d2))
                min_d2 = float(d2[min_pos])
                if min_d2 <= best_dist_sq + 1e-18:
                    # Deterministic tie-breaking by (orig_triA, orig_triB)
                    tie_candidates = np.nonzero(d2 <= min_d2 + 1e-18)[0]
                    for pos in tie_candidates:
                        cand_d2 = float(d2[pos])
                        cand_tA = int(bvh_a.orig_tri_indices[ga[pos]])
                        cand_tB = int(bvh_b.orig_tri_indices[gb[pos]])
                        is_strictly_better = cand_d2 < best_dist_sq - 1e-18
                        is_better_tie = (
                            abs(cand_d2 - best_dist_sq) <= 1e-18
                            and (cand_tA, cand_tB) < (best_triA, best_triB)
                        )
                        if is_strictly_better or is_better_tie:
                            best_dist_sq = max(0.0, cand_d2)
                            best_pA = pA[pos].copy()
                            best_pB = pB[pos].copy()
                            best_baryA = bA[pos].copy()
                            best_baryB = bB[pos].copy()
                            best_triA = cand_tA
                            best_triB = cand_tB
                if best_dist_sq == 0.0:
                    break
            else:
                split_a = (not a_is_leaf) and (
                    b_is_leaf or node_a.extent_sq >= node_b.extent_sq
                )
                if split_a:
                    for child_a in (node_a.left, node_a.right):
                        ca = bvh_a.nodes[child_a]
                        c_lb = _aabb_to_aabb_dist_sq(
                            ca.bbox_min, ca.bbox_max, node_b.bbox_min, node_b.bbox_max
                        )
                        if c_lb <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12:
                            heapq.heappush(heap, (c_lb, tie_counter, child_a, idx_b))
                            tie_counter += 1
                else:
                    for child_b in (node_b.left, node_b.right):
                        cb = bvh_b.nodes[child_b]
                        c_lb = _aabb_to_aabb_dist_sq(
                            node_a.bbox_min, node_a.bbox_max, cb.bbox_min, cb.bbox_max
                        )
                        if c_lb <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12:
                            heapq.heappush(heap, (c_lb, tie_counter, idx_a, child_b))
                            tie_counter += 1

    dist_mm = float(math.sqrt(max(0.0, best_dist_sq)))
    if dist_mm <= COINCIDENT_DISTANCE_EPSILON_MM:
        dist_mm = 0.0
    surfaces_intersect = bool(dist_mm == 0.0)

    bary_a_norm = _normalize_barycentric(best_baryA)
    bary_b_norm = _normalize_barycentric(best_baryB)

    return {
        "distanceMm": _norm_zero(dist_mm),
        "pointA": _norm_vec3(best_pA),
        "pointB": _norm_vec3(best_pB),
        "surfacesIntersect": surfaces_intersect,
        "featureA": _classify_barycentric_feature(np.asarray(bary_a_norm)),
        "featureB": _classify_barycentric_feature(np.asarray(bary_b_norm)),
        "triangleIndexA": int(best_triA),
        "triangleIndexB": int(best_triB),
        "barycentricA": bary_a_norm,
        "barycentricB": bary_b_norm,
    }


def _build_point_bvh(
    pts: np.ndarray,
    orig_indices: np.ndarray,
    *,
    leaf_size: int = VERTEX_BVH_LEAF_SIZE,
) -> tuple[list[_BvhNode], np.ndarray, np.ndarray]:
    n = int(pts.shape[0])
    order = np.arange(n, dtype=np.int64)
    nodes: list[_BvhNode] = []

    def _build(start: int, end: int) -> int:
        idx_slice = order[start:end]
        p_slice = pts[idx_slice]
        bmin = np.min(p_slice, axis=0)
        bmax = np.max(p_slice, axis=0)
        ext = bmax - bmin
        extent_sq = float(ext[0] * ext[0] + ext[1] * ext[1] + ext[2] * ext[2])
        count = end - start
        node_id = len(nodes)
        if count <= leaf_size:
            nodes.append(_BvhNode(bmin, bmax, extent_sq, -1, -1, start, count))
            return node_id
        axis = int(np.argmax(ext))
        mid = count // 2
        if float(ext[axis]) > 0.0:
            part = np.argpartition(p_slice[:, axis], mid)
            order[start:end] = idx_slice[part]
        nodes.append(_BvhNode(bmin, bmax, extent_sq, -1, -1, 0, 0))
        left_id = _build(start, start + mid)
        right_id = _build(start + mid, end)
        nodes[node_id].left = left_id
        nodes[node_id].right = right_id
        return node_id

    _build(0, n)
    return nodes, np.ascontiguousarray(pts[order], dtype=np.float64), orig_indices[order]


def _find_incident_triangle_and_bary(
    tris: np.ndarray, vertex_idx: int
) -> tuple[int, list[float]]:
    hits = np.nonzero(
        (tris[:, 0] == vertex_idx) | (tris[:, 1] == vertex_idx) | (tris[:, 2] == vertex_idx)
    )[0]
    if hits.size == 0:
        return 0, [1.0, 0.0, 0.0]
    tri_idx = int(hits[0])
    row = tris[tri_idx]
    if int(row[0]) == vertex_idx:
        return tri_idx, [1.0, 0.0, 0.0]
    if int(row[1]) == vertex_idx:
        return tri_idx, [0.0, 1.0, 0.0]
    return tri_idx, [0.0, 0.0, 1.0]


def _compute_vertex_sampled_surface_distance(
    verts_a: np.ndarray,
    tris_a: np.ndarray,
    verts_b: np.ndarray,
    tris_b: np.ndarray,
    *,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Compute declared approximate vertex-to-vertex minimum surface distance (conservative upper bound)."""
    # Restrict to vertices referenced by triangles
    used_a = np.unique(tris_a.ravel()).astype(np.int64)
    used_b = np.unique(tris_b.ravel()).astype(np.int64)
    pts_a = verts_a[used_a]
    pts_b = verts_b[used_b]

    # Seed upper bound with sampled vertex pair
    sa = np.linspace(0, pts_a.shape[0] - 1, min(128, pts_a.shape[0]), dtype=np.int64)
    sb = np.linspace(0, pts_b.shape[0] - 1, min(128, pts_b.shape[0]), dtype=np.int64)
    diff_s = pts_a[sa][:, None, :] - pts_b[sb][None, :, :]
    d2_s = np.einsum("ijk,ijk->ij", diff_s, diff_s)
    best_flat = int(np.argmin(d2_s))
    bi_s, bj_s = np.unravel_index(best_flat, d2_s.shape)
    best_dist_sq = float(d2_s[bi_s, bj_s])
    best_va = int(used_a[sa[bi_s]])
    best_vb = int(used_b[sb[bj_s]])

    if best_dist_sq > 0.0:
        min_b = np.min(pts_b, axis=0)
        max_b = np.max(pts_b, axis=0)
        lb_a = _aabb_array_to_single_aabb_dist_sq(pts_a, pts_a, min_b, max_b)
        ka = np.nonzero(lb_a <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12)[0]
        if ka.size == 0:
            ka = np.array([sa[bi_s]], dtype=np.int64)

        min_a = np.min(pts_a[ka], axis=0)
        max_a = np.max(pts_a[ka], axis=0)
        lb_b = _aabb_array_to_single_aabb_dist_sq(pts_b, pts_b, min_a, max_a)
        kb = np.nonzero(lb_b <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12)[0]
        if kb.size == 0:
            kb = np.array([sb[bj_s]], dtype=np.int64)

        nodes_a, ord_a, orig_a = _build_point_bvh(pts_a[ka], used_a[ka])
        nodes_b, ord_b, orig_b = _build_point_bvh(pts_b[kb], used_b[kb])

        root_lb = _aabb_to_aabb_dist_sq(
            nodes_a[0].bbox_min, nodes_a[0].bbox_max, nodes_b[0].bbox_min, nodes_b[0].bbox_max
        )
        heap: list[tuple[float, int, int, int]] = [(root_lb, 0, 0, 0)]
        tie = 1
        pops = 0
        while heap:
            pops += 1
            if is_cancelled is not None and (pops & 0xFF) == 0 and is_cancelled():
                raise SpatialDistanceError(
                    "CANCELLED",
                    "spatial.distance was cancelled during vertex-sampled BVH traversal.",
                    details={"reason": "CANCELLED_DURING_TRAVERSAL"},
                    retryable=False,
                )
            lb_sq, _t, ia, ib = heapq.heappop(heap)
            if lb_sq > best_dist_sq + best_dist_sq * 1e-12 + 1e-12:
                break
            na = nodes_a[ia]
            nb = nodes_b[ib]
            if na.left < 0 and nb.left < 0:
                pa = ord_a[na.start : na.start + na.count]
                pb = ord_b[nb.start : nb.start + nb.count]
                diff = pa[:, None, :] - pb[None, :, :]
                d2 = np.einsum("ijk,ijk->ij", diff, diff)
                min_flat = int(np.argmin(d2))
                la, lb = np.unravel_index(min_flat, d2.shape)
                cand_d2 = float(d2[la, lb])
                cand_va = int(orig_a[na.start + la])
                cand_vb = int(orig_b[nb.start + lb])
                if cand_d2 < best_dist_sq - 1e-18 or (
                    abs(cand_d2 - best_dist_sq) <= 1e-18
                    and (cand_va, cand_vb) < (best_va, best_vb)
                ):
                    best_dist_sq = max(0.0, cand_d2)
                    best_va = cand_va
                    best_vb = cand_vb
                    if best_dist_sq == 0.0:
                        break
            else:
                split_a = (na.left >= 0) and (nb.left < 0 or na.extent_sq >= nb.extent_sq)
                if split_a:
                    for ca in (na.left, na.right):
                        c_lb = _aabb_to_aabb_dist_sq(
                            nodes_a[ca].bbox_min,
                            nodes_a[ca].bbox_max,
                            nb.bbox_min,
                            nb.bbox_max,
                        )
                        if c_lb <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12:
                            heapq.heappush(heap, (c_lb, tie, ca, ib))
                            tie += 1
                else:
                    for cb in (nb.left, nb.right):
                        c_lb = _aabb_to_aabb_dist_sq(
                            na.bbox_min,
                            na.bbox_max,
                            nodes_b[cb].bbox_min,
                            nodes_b[cb].bbox_max,
                        )
                        if c_lb <= best_dist_sq + best_dist_sq * 1e-12 + 1e-12:
                            heapq.heappush(heap, (c_lb, tie, ia, cb))
                            tie += 1

    dist_mm = float(math.sqrt(max(0.0, best_dist_sq)))
    if dist_mm <= COINCIDENT_DISTANCE_EPSILON_MM:
        dist_mm = 0.0

    tri_a_idx, bary_a = _find_incident_triangle_and_bary(tris_a, best_va)
    tri_b_idx, bary_b = _find_incident_triangle_and_bary(tris_b, best_vb)
    return {
        "distanceMm": _norm_zero(dist_mm),
        "pointA": _norm_vec3(verts_a[best_va]),
        "pointB": _norm_vec3(verts_b[best_vb]),
        "surfacesIntersect": bool(dist_mm == 0.0),
        "featureA": "vertex",
        "featureB": "vertex",
        "triangleIndexA": tri_a_idx,
        "triangleIndexB": tri_b_idx,
        "barycentricA": bary_a,
        "barycentricB": bary_b,
    }


def compute_surface_distance_arrays(
    verts_a: np.ndarray,
    tris_a: np.ndarray,
    verts_b: np.ndarray,
    tris_b: np.ndarray,
    *,
    approximation_mode: str = "exact-continuous-triangle",
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Direct public helper for testing/computing surface distance on validated NumPy mesh arrays."""
    if approximation_mode not in SUPPORTED_APPROX_MODES:
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"Unsupported approximationMode {approximation_mode!r}.",
            details={"reason": "INVALID_APPROXIMATION_MODE"},
        )
    max_edge_a = audit_triangle_mesh(verts_a, tris_a, side="meshA")
    max_edge_b = audit_triangle_mesh(verts_b, tris_b, side="meshB")

    if approximation_mode == "exact-continuous-triangle":
        res = _compute_exact_continuous_surface_distance(
            verts_a, tris_a, verts_b, tris_b, is_cancelled=is_cancelled
        )
        res["maxErrorBoundMm"] = 0.0
    else:
        res = _compute_vertex_sampled_surface_distance(
            verts_a, tris_a, verts_b, tris_b, is_cancelled=is_cancelled
        )
        # Rigorous geometric triangle-inequality upper bound: every point in triangle T is within (2/3)*L_max(T) of a vertex
        res["maxErrorBoundMm"] = _norm_zero((2.0 / 3.0) * (max_edge_a + max_edge_b))

    res["meshAMaxEdgeLengthMm"] = _norm_zero(max_edge_a)
    res["meshBMaxEdgeLengthMm"] = _norm_zero(max_edge_b)
    return res


# --- Worker Operations ---


def run_spatial_distance_point_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute interactive Euclidean point-to-point distance in patient LPS mm (zero VTK/SimpleITK imports)."""
    if not isinstance(raw_payload, dict):
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            "spatial.distancePoint payload must be a JSON object.",
        )

    if "schemaVersion" in raw_payload:
        try:
            check_schema_version(raw_payload)
        except Exception as exc:
            raise SpatialDistanceError(
                "UNSUPPORTED_SCHEMA_VERSION",
                f"Unsupported schemaVersion {raw_payload.get('schemaVersion')!r}; expected {SCHEMA_VERSION}.",
                details={"receivedSchemaVersion": raw_payload.get("schemaVersion")},
            ) from exc

    p_a = _validate_vec3(raw_payload.get("pointA"), "pointA")
    p_b = _validate_vec3(raw_payload.get("pointB"), "pointB")
    frame_a = _validate_frame_id(raw_payload.get("frameIdA"), "frameIdA")
    frame_b = _validate_frame_id(raw_payload.get("frameIdB"), "frameIdB")

    if frame_a != frame_b:
        raise SpatialDistanceError(
            "SPATIAL_MISMATCH",
            f"Point endpoints belong to different spatial reference frames ('{frame_a}' vs '{frame_b}').",
            details={
                "reason": "FRAME_ID_MISMATCH",
                "frameIdA": frame_a,
                "frameIdB": frame_b,
            },
            suggestions=[
                "Ensure both points share the same registered patient LPS frameId, or explicitly transform coordinates via spatial.transformPoint first."
            ],
        )

    label_a = sanitize_public_text(str(raw_payload.get("labelA") or "Point A"), "Point A")
    label_b = sanitize_public_text(str(raw_payload.get("labelB") or "Point B"), "Point B")

    raw_output_dir = raw_payload.get("outputDir")
    if not isinstance(raw_output_dir, str) or not raw_output_dir.strip():
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            "spatial.distancePoint requires a non-empty outputDir.",
            details={"field": "outputDir"},
        )

    allowed_root = raw_payload.get("allowedRoot")
    allowed_output_root = raw_payload.get("allowedOutputRoot")
    output_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_output_root, str) and allowed_output_root.strip():
        output_extra_roots.append(("allowedOutputRoot", allowed_output_root.strip()))

    try:
        output_dir = _resolve_authorized_path(
            raw_output_dir,
            allowed_root=allowed_root,
            label="outputDir",
            extra_roots=output_extra_roots,
        )
    except DicomDecodeError as exc:
        raise SpatialDistanceError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    delta = p_b - p_a
    dist_mm = float(math.sqrt(float(delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2])))
    if dist_mm <= COINCIDENT_DISTANCE_EPSILON_MM:
        dist_mm = 0.0
    is_coincident = bool(dist_mm == 0.0)
    midpoint = 0.5 * (p_a + p_b)

    point_a_out = _norm_vec3(p_a)
    point_b_out = _norm_vec3(p_b)
    midpoint_out = _norm_vec3(midpoint)
    delta_out = _norm_vec3(delta)
    dist_out = _norm_zero(dist_mm)

    definition_description = (
        "Exact IEEE-754 double-precision 3D Euclidean distance "
        "sqrt((xB-xA)^2 + (yB-yA)^2 + (zB-zA)^2) between two LPS millimeter points in a shared registered frameId."
    )
    error_model_description = (
        "Analytical exact Euclidean distance in IEEE-754 binary64 (~1e-12 mm relative rounding); "
        "cross-runtime parity tolerance 1e-6 mm. Zero approximation or mesh simplification applied."
    )
    result_digest = _sha256_hex(
        _canonical_json_bytes(
            {
                "definition": "point-to-point",
                "algorithmId": SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
                "algorithmVersion": SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
                "frameId": frame_a,
                "unit": "mm",
                "coordinateSystem": "LPS",
                "pointA": point_a_out,
                "pointB": point_b_out,
                "distanceMm": dist_out,
            }
        )
    )
    computed_at = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")

    report = {
        "schemaVersion": SCHEMA_VERSION,
        "definition": "point-to-point",
        "definitionDescription": definition_description,
        "unit": "mm",
        "coordinateSystem": "LPS",
        "frameId": frame_a,
        "labelA": label_a,
        "labelB": label_b,
        "distanceMm": dist_out,
        "pointA": point_a_out,
        "pointB": point_b_out,
        "midpointLPS": midpoint_out,
        "deltaLPS": delta_out,
        "isCoincident": is_coincident,
        "algorithmId": SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
        "engineVersion": ENGINE_VERSION,
        "isApproximation": False,
        "approximationSemantics": "exact-double-precision-euclidean",
        "precisionMm": 1e-12,
        "toleranceMm": SPATIAL_DISTANCE_POINT_TOLERANCE_MM,
        "maxErrorBoundMm": 0.0,
        "distanceLowerBoundMm": dist_out,
        "distanceUpperBoundMm": dist_out,
        "errorModelDescription": error_model_description,
        "resultDigestSha256": result_digest,
        "computedAt": computed_at,
    }
    report_bytes = _canonical_json_bytes(report)
    staged_path = output_dir / STAGED_DISTANCE_REPORT_FILENAME
    _atomic_write_bytes(staged_path, report_bytes)
    report_sha = _sha256_hex(report_bytes)

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial.distancePoint] frame={frame_a} distanceMm={dist_out:.6f} coincident={is_coincident}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "definition": "point-to-point",
        "definitionDescription": definition_description,
        "unit": "mm",
        "coordinateSystem": "LPS",
        "frameId": frame_a,
        "distanceMm": dist_out,
        "pointA": point_a_out,
        "pointB": point_b_out,
        "midpointLPS": midpoint_out,
        "deltaLPS": delta_out,
        "isCoincident": is_coincident,
        "algorithmId": SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
        "engineVersion": ENGINE_VERSION,
        "isApproximation": False,
        "approximationSemantics": "exact-double-precision-euclidean",
        "precisionMm": 1e-12,
        "toleranceMm": SPATIAL_DISTANCE_POINT_TOLERANCE_MM,
        "maxErrorBoundMm": 0.0,
        "distanceLowerBoundMm": dist_out,
        "distanceUpperBoundMm": dist_out,
        "errorModelDescription": error_model_description,
        "resultDigestSha256": result_digest,
        "stagedResultFileName": STAGED_DISTANCE_REPORT_FILENAME,
        "stagedResultSha256": report_sha,
        "stagedResultByteLength": len(report_bytes),
        "computedAt": computed_at,
    }


def _resolve_mesh_paths(
    mesh_spec: Any,
    *,
    side: str,
    allowed_root: Any,
    input_extra_roots: list[tuple[str, str | pathlib.Path]],
) -> tuple[pathlib.Path | None, pathlib.Path | None, str, int, int]:
    if not isinstance(mesh_spec, dict):
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"spatial.distanceSurface requires a valid {side} descriptor.",
            details={"field": side},
        )

    frame_id = _validate_frame_id(mesh_spec.get("frameId"), f"{side}.frameId")
    exp_v = mesh_spec.get("expectedVertexCount", 0)
    exp_t = mesh_spec.get("expectedTriangleCount", 0)
    if not _is_strict_int(exp_v) or exp_v < 0 or not _is_strict_int(exp_t) or exp_t < 0:
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"{side} expectedVertexCount and expectedTriangleCount must be non-negative integers.",
            details={"field": side},
        )

    vtp_path: pathlib.Path | None = None
    raw_vtp = mesh_spec.get("vtpPath")
    if raw_vtp is not None:
        if not isinstance(raw_vtp, str) or not raw_vtp.strip():
            raise SpatialDistanceError(
                "INVALID_ARGUMENT",
                f"{side}.vtpPath must be a non-empty string or null.",
            )
        try:
            vtp_path = _resolve_authorized_path(
                raw_vtp,
                allowed_root=allowed_root,
                label=f"{side}.vtpPath",
                extra_roots=input_extra_roots,
            )
        except DicomDecodeError as exc:
            raise SpatialDistanceError(
                exc.code,
                exc.message,
                details=exc.details,
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

    bin_path: pathlib.Path | None = None
    raw_bin = mesh_spec.get("binaryGeometryPath")
    if raw_bin is not None:
        if not isinstance(raw_bin, str) or not raw_bin.strip():
            raise SpatialDistanceError(
                "INVALID_ARGUMENT",
                f"{side}.binaryGeometryPath must be a non-empty string or null.",
            )
        try:
            bin_path = _resolve_authorized_path(
                raw_bin,
                allowed_root=allowed_root,
                label=f"{side}.binaryGeometryPath",
                extra_roots=input_extra_roots,
            )
        except DicomDecodeError as exc:
            raise SpatialDistanceError(
                exc.code,
                exc.message,
                details=exc.details,
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

    if vtp_path is None and bin_path is None:
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"Surface mesh {side} has neither a VTP nor an MSBG binary geometry asset available.",
            details={"reason": "MISSING_MESH_GEOMETRY_ASSET", "meshSide": side},
        )

    return vtp_path, bin_path, frame_id, int(exp_v), int(exp_t)


def run_spatial_distance_surface_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute continuous triangle-to-triangle (or declared approximate) minimum surface distance."""

    def _progress(pct: int, phase: str, message: str) -> None:
        if emit_progress is not None:
            emit_progress(pct, phase, message)

    def _check_cancelled(phase: str) -> None:
        if is_cancelled is not None and is_cancelled():
            raise SpatialDistanceError(
                "CANCELLED",
                f"spatial.distanceSurface was cancelled during phase '{phase}'.",
                details={"reason": "CANCELLED_AT_PHASE", "phase": phase},
                retryable=False,
            )

    if not isinstance(raw_payload, dict):
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            "spatial.distanceSurface payload must be a JSON object.",
        )

    if "schemaVersion" in raw_payload:
        try:
            check_schema_version(raw_payload)
        except Exception as exc:
            raise SpatialDistanceError(
                "UNSUPPORTED_SCHEMA_VERSION",
                f"Unsupported schemaVersion {raw_payload.get('schemaVersion')!r}; expected {SCHEMA_VERSION}.",
                details={"receivedSchemaVersion": raw_payload.get("schemaVersion")},
            ) from exc

    approx_mode = raw_payload.get("approximationMode", "exact-continuous-triangle")
    if approx_mode not in SUPPORTED_APPROX_MODES:
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            f"Unsupported approximationMode {approx_mode!r}; expected 'exact-continuous-triangle' or 'vertex-sampled-approx'.",
            details={"reason": "INVALID_APPROXIMATION_MODE", "approximationMode": approx_mode},
        )

    allowed_root = raw_payload.get("allowedRoot")
    allowed_input_root = raw_payload.get("allowedInputRoot")
    allowed_output_root = raw_payload.get("allowedOutputRoot")

    input_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_input_root, str) and allowed_input_root.strip():
        input_extra_roots.append(("allowedInputRoot", allowed_input_root.strip()))
    output_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_output_root, str) and allowed_output_root.strip():
        output_extra_roots.append(("allowedOutputRoot", allowed_output_root.strip()))

    raw_output_dir = raw_payload.get("outputDir")
    if not isinstance(raw_output_dir, str) or not raw_output_dir.strip():
        raise SpatialDistanceError(
            "INVALID_ARGUMENT",
            "spatial.distanceSurface requires a non-empty outputDir.",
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
        raise SpatialDistanceError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    vtp_a, bin_a, frame_a, exp_va, exp_ta = _resolve_mesh_paths(
        raw_payload.get("meshA"),
        side="meshA",
        allowed_root=allowed_root,
        input_extra_roots=input_extra_roots,
    )
    vtp_b, bin_b, frame_b, exp_vb, exp_tb = _resolve_mesh_paths(
        raw_payload.get("meshB"),
        side="meshB",
        allowed_root=allowed_root,
        input_extra_roots=input_extra_roots,
    )

    if frame_a != frame_b:
        raise SpatialDistanceError(
            "SPATIAL_MISMATCH",
            f"Surface meshes belong to different spatial reference frames ('{frame_a}' vs '{frame_b}').",
            details={
                "reason": "FRAME_ID_MISMATCH",
                "frameIdA": frame_a,
                "frameIdB": frame_b,
            },
            suggestions=[
                "Both surfaces must share the same registered patient LPS frameId before computing surface distance."
            ],
        )

    # Pre-allocation heavy worker memory budget check BEFORE reading vertex/triangle arrays!
    estimated_bytes = estimate_surface_distance_memory_bytes(
        exp_va, exp_ta, exp_vb, exp_tb
    )
    _check_memory_budget_or_raise(
        estimated_bytes,
        raw_payload.get("limits"),
        context_label="spatial.distanceSurface",
        extra_details={
            "meshAExpectedVertices": exp_va,
            "meshAExpectedTriangles": exp_ta,
            "meshBExpectedVertices": exp_vb,
            "meshBExpectedTriangles": exp_tb,
            "approximationMode": approx_mode,
        },
    )

    step_delay_ms = _resolve_test_step_delay_ms()
    _check_cancelled("initializing")
    _progress(10, "loading", "Loading fixed triangle surface meshes.")
    if step_delay_ms > 0:
        time.sleep(step_delay_ms / 1000.0)
        _check_cancelled("loading")

    vtk_version: str | None = None

    def _load_one(
        vtp_p: pathlib.Path | None,
        bin_p: pathlib.Path | None,
        side: str,
    ) -> tuple[np.ndarray, np.ndarray, str, int]:
        nonlocal vtk_version
        # Prefer .vtp (full float64 precision) when available; fall back to .msbg (pure NumPy f32)
        if vtp_p is not None and vtp_p.is_file():
            verts, tris, prec, vv = _load_vtp_mesh(vtp_p, side=side)
            vtk_version = vv
            return verts, tris, "vtp", prec
        if bin_p is not None and bin_p.is_file():
            verts, tris, prec = _load_msbg_mesh(bin_p, side=side)
            return verts, tris, "msbg-f32", prec
        raise SpatialDistanceError(
            "CORRUPT_ASSET",
            f"Surface mesh {side} geometry asset file is missing from immutable storage.",
            details={"reason": "MISSING_MESH_GEOMETRY_ASSET", "meshSide": side},
        )

    verts_a, tris_a, fmt_a, prec_a = _load_one(vtp_a, bin_a, "meshA")
    verts_b, tris_b, fmt_b, prec_b = _load_one(vtp_b, bin_b, "meshB")

    # Re-check actual loaded counts against memory budget before building BVH
    actual_est = estimate_surface_distance_memory_bytes(
        int(verts_a.shape[0]),
        int(tris_a.shape[0]),
        int(verts_b.shape[0]),
        int(tris_b.shape[0]),
    )
    _check_memory_budget_or_raise(
        actual_est,
        raw_payload.get("limits"),
        context_label="spatial.distanceSurface",
        extra_details={
            "meshAVertices": int(verts_a.shape[0]),
            "meshATriangles": int(tris_a.shape[0]),
            "meshBVertices": int(verts_b.shape[0]),
            "meshBTriangles": int(tris_b.shape[0]),
        },
    )

    _progress(35, "auditing", "Auditing mesh geometry (non-empty, finite, non-degenerate triangles).")
    max_edge_a = audit_triangle_mesh(verts_a, tris_a, side="meshA")
    max_edge_b = audit_triangle_mesh(verts_b, tris_b, side="meshB")
    _check_cancelled("auditing")

    _progress(
        55,
        "computing",
        f"Computing {approx_mode} minimum surface distance ({tris_a.shape[0]} vs {tris_b.shape[0]} triangles).",
    )
    if step_delay_ms > 0:
        time.sleep(step_delay_ms / 1000.0)
        _check_cancelled("computing")

    try:
        if approx_mode == "exact-continuous-triangle":
            geom = _compute_exact_continuous_surface_distance(
                verts_a, tris_a, verts_b, tris_b, is_cancelled=is_cancelled
            )
        else:
            geom = _compute_vertex_sampled_surface_distance(
                verts_a, tris_a, verts_b, tris_b, is_cancelled=is_cancelled
            )
    except SpatialDistanceError as exc:
        if exc.code == "CANCELLED":
            cleanup_staging_temp_files(output_dir)
        raise

    _check_cancelled("validating")
    _progress(85, "validating", "Verifying endpoints, precision bounds, and staging report.")

    p_a = np.asarray(geom["pointA"], dtype=np.float64)
    p_b = np.asarray(geom["pointB"], dtype=np.float64)
    delta = p_b - p_a
    midpoint = 0.5 * (p_a + p_b)
    dist_mm = float(geom["distanceMm"])

    # Independent endpoint consistency check
    recomputed_dist = float(np.linalg.norm(delta))
    if abs(recomputed_dist - dist_mm) > 1e-6:
        raise SpatialDistanceError(
            "WORKER_FAILED",
            "Surface distance post-condition failed: ||pointB - pointA|| disagrees with distanceMm.",
            details={
                "reason": "ENDPOINT_DISTANCE_INCONSISTENCY",
                "distanceMm": dist_mm,
                "recomputedDistanceMm": recomputed_dist,
            },
        )

    min_prec_bits = min(prec_a, prec_b)
    if min_prec_bits == 64:
        precision_mm = 1e-9
        tolerance_mm = SPATIAL_DISTANCE_SURFACE_F64_TOLERANCE_MM
        quant_bound_mm = 0.0
    else:
        max_coord = max(
            1.0,
            float(np.max(np.abs(verts_a))),
            float(np.max(np.abs(verts_b))),
        )
        # Float32 quantization upper bound per axis: 0.5 * eps_f32 * max_coord; for 2 endpoints in 3D: <= sqrt(3) * eps_f32 * max_coord
        quant_bound_mm = float(math.sqrt(3.0) * np.finfo(np.float32).eps * max_coord)
        precision_mm = 1e-5
        tolerance_mm = SPATIAL_DISTANCE_SURFACE_F32_TOLERANCE_MM

    if approx_mode == "exact-continuous-triangle":
        algorithm_id = SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID
        is_approx = False
        approx_semantics = "exact-continuous-triangle-to-triangle"
        max_err_bound = _norm_zero(quant_bound_mm)
        lower_bound = _norm_zero(max(0.0, dist_mm - max_err_bound))
        upper_bound = _norm_zero(dist_mm + max_err_bound)
        definition_description = (
            "Exact continuous minimum Euclidean surface distance "
            "min_{p in M_A, q in M_B} ||p - q||_2 over all closed triangles (vertices, edges, "
            "face interiors, and transverse intersections) of two fixed LPS triangle meshes."
        )
        error_model_description = (
            f"Exact continuous triangle-to-triangle BVH evaluation on fixed meshes "
            f"(meshA={fmt_a}/{prec_a}-bit, meshB={fmt_b}/{prec_b}-bit; "
            f"numerical precision {precision_mm:g} mm, verification tolerance {tolerance_mm:g} mm, "
            f"quantization error bound <= {max_err_bound:.3e} mm). "
            "Distance is exact on the supplied fixed triangle meshes; any upstream VTK isosurface "
            "smoothing or decimation is recorded in simplificationParameters."
        )
    else:
        algorithm_id = SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID
        is_approx = True
        approx_semantics = "vertex-only-upper-bound-sampling"
        tri_bound = (2.0 / 3.0) * (max_edge_a + max_edge_b)
        max_err_bound = _norm_zero(tri_bound + quant_bound_mm)
        lower_bound = _norm_zero(max(0.0, dist_mm - max_err_bound))
        upper_bound = _norm_zero(dist_mm + quant_bound_mm)
        definition_description = (
            "Declared approximate vertex-sampled surface distance "
            "min_{v in V(M_A), w in V(M_B)} ||v - w||_2 over mesh vertices only "
            "(conservative upper bound on continuous surface distance)."
        )
        error_model_description = (
            f"APPROXIMATE vertex-only sampling (upper bound on true continuous surface distance): "
            f"exact distance d_exact satisfies [{lower_bound:.6f}, {upper_bound:.6f}] mm, "
            f"guaranteed error bound <= (2/3)*(L_max(meshA)={max_edge_a:.6f} + L_max(meshB)={max_edge_b:.6f}) "
            f"= {max_err_bound:.6f} mm."
        )

    is_coincident = bool(dist_mm == 0.0)
    point_a_out = _norm_vec3(p_a)
    point_b_out = _norm_vec3(p_b)
    midpoint_out = _norm_vec3(midpoint)
    delta_out = _norm_vec3(delta)
    dist_out = _norm_zero(dist_mm)

    result_digest = _sha256_hex(
        _canonical_json_bytes(
            {
                "definition": "surface-to-surface",
                "algorithmId": algorithm_id,
                "algorithmVersion": SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
                "approximationMode": approx_mode,
                "frameId": frame_a,
                "unit": "mm",
                "coordinateSystem": "LPS",
                "distanceMm": dist_out,
                "pointA": point_a_out,
                "pointB": point_b_out,
                "triangleIndexA": geom["triangleIndexA"],
                "triangleIndexB": geom["triangleIndexB"],
            }
        )
    )
    computed_at = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")

    report = {
        "schemaVersion": SCHEMA_VERSION,
        "definition": "surface-to-surface",
        "definitionDescription": definition_description,
        "unit": "mm",
        "coordinateSystem": "LPS",
        "frameId": frame_a,
        "distanceMm": dist_out,
        "pointA": point_a_out,
        "pointB": point_b_out,
        "midpointLPS": midpoint_out,
        "deltaLPS": delta_out,
        "isCoincident": is_coincident,
        "surfacesIntersect": bool(geom["surfacesIntersect"]),
        "featureA": geom["featureA"],
        "featureB": geom["featureB"],
        "triangleIndexA": geom["triangleIndexA"],
        "triangleIndexB": geom["triangleIndexB"],
        "barycentricA": geom["barycentricA"],
        "barycentricB": geom["barycentricB"],
        "algorithmId": algorithm_id,
        "algorithmVersion": SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
        "engineVersion": ENGINE_VERSION,
        "vtkVersion": vtk_version,
        "approximationMode": approx_mode,
        "isApproximation": is_approx,
        "approximationSemantics": approx_semantics,
        "precisionMm": precision_mm,
        "toleranceMm": tolerance_mm,
        "maxErrorBoundMm": max_err_bound,
        "distanceLowerBoundMm": lower_bound,
        "distanceUpperBoundMm": upper_bound,
        "errorModelDescription": error_model_description,
        "meshAVertexCount": int(verts_a.shape[0]),
        "meshATriangleCount": int(tris_a.shape[0]),
        "meshAGeometrySourceFormat": fmt_a,
        "meshAVertexPrecisionBits": prec_a,
        "meshAMaxEdgeLengthMm": _norm_zero(max_edge_a),
        "meshBVertexCount": int(verts_b.shape[0]),
        "meshBTriangleCount": int(tris_b.shape[0]),
        "meshBGeometrySourceFormat": fmt_b,
        "meshBVertexPrecisionBits": prec_b,
        "meshBMaxEdgeLengthMm": _norm_zero(max_edge_b),
        "resultDigestSha256": result_digest,
        "computedAt": computed_at,
    }
    report_bytes = _canonical_json_bytes(report)
    staged_path = output_dir / STAGED_DISTANCE_REPORT_FILENAME
    _atomic_write_bytes(staged_path, report_bytes)
    report_sha = _sha256_hex(report_bytes)

    _progress(100, "staged", "Surface distance measurement staged and verified.")
    if emit_stderr is not None:
        emit_stderr(
            f"[spatial.distanceSurface] mode={approx_mode} frame={frame_a} distanceMm={dist_out:.6f} "
            f"features=({geom['featureA']},{geom['featureB']}) tris=({tris_a.shape[0]},{tris_b.shape[0]})"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        **report,
        "stagedResultFileName": STAGED_DISTANCE_REPORT_FILENAME,
        "stagedResultSha256": report_sha,
        "stagedResultByteLength": len(report_bytes),
    }
