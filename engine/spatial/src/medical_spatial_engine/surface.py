"""VTK Flying Edges 3D surface reconstruction in patient world LPS mm space.

Implements Medical Spatial M0 surface reconstruction invariants (docs/plan.md §8.1–8.3):
- Extracts the 0.5 isosurface on a single-object cropped local binary mask (`uint8` {0, 1})
  using `vtkFlyingEdges3D`.
- Pads background (`0`) voxels on all 6 faces of the cropped bounding box to cleanly close
  boundary-touching masks.
- Applies the exact cropped+padded 4x4 `voxelToWorld` affine matrix (handling non-zero
  origins, anisotropic spacing, rotations, and axis flips / negative determinants) so all
  output vertices and normals live in patient world LPS millimeters.
- Counts and removes degenerate (zero-area) triangles, verifies LPS bounds, computes
  `vtkMassProperties` enclosed volume (explicitly distinguished from authoritative mask
  voxel volume), and writes VTP + compact binary buffers (`vertices.f32.bin`,
  `normals.f32.bin`, `indices.u32.bin`) + `surface-manifest.json` with zero host path leaks.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import pathlib
from typing import Any

import numpy as np

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _atomic_write_json,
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
    check_schema_version,
    validate_regular_grid,
)

DEGENERATE_TRIANGLE_AREA_EPSILON_MM2 = 1e-12
VOLUME_MEASUREMENT_NOTE = (
    "surfaceEnclosedVolumeMm3 is computed on the reconstructed VTK Flying Edges triangle mesh "
    "via vtkMassProperties and is an isosurface approximation; it MUST NOT replace the "
    "authoritative mask voxel volume (maskVolumeMm3 = count * |det(voxelToWorld[0:3,0:3])|)."
)


class SurfaceReconstructionError(Exception):
    """Structured surface reconstruction error with redacted public messages."""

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
            f"Surface reconstruction failed with {code}.",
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


def _resolve_path(
    raw_path: str | pathlib.Path,
    *,
    allowed_root: str | pathlib.Path | None,
    label: str,
) -> pathlib.Path:
    try:
        return _resolve_authorized_path(raw_path, allowed_root=allowed_root, label=label)
    except DicomDecodeError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _extract_triangles_from_polydata(polydata: Any) -> tuple[np.ndarray, np.ndarray]:
    """Return (points_f64 [N, 3], triangles_u32 [M, 3]) from a triangulated vtkPolyData."""
    from vtkmodules.util import numpy_support

    vtk_pts = polydata.GetPoints()
    if vtk_pts is None or vtk_pts.GetNumberOfPoints() == 0:
        return np.zeros((0, 3), dtype=np.float64), np.zeros((0, 3), dtype=np.uint32)

    pts = np.asarray(
        numpy_support.vtk_to_numpy(vtk_pts.GetData()),
        dtype=np.float64,
    ).reshape((-1, 3))

    polys = polydata.GetPolys()
    if polys is None or polys.GetNumberOfCells() == 0:
        return pts, np.zeros((0, 3), dtype=np.uint32)

    conn = numpy_support.vtk_to_numpy(polys.GetConnectivityArray())
    offsets = numpy_support.vtk_to_numpy(polys.GetOffsetsArray())
    counts = np.diff(offsets)
    if counts.size == 0:
        return pts, np.zeros((0, 3), dtype=np.uint32)
    if np.all(counts == 3):
        tris = np.asarray(conn, dtype=np.uint32).reshape((-1, 3))
        return pts, tris

    # Fallback if any non-triangle polygon remained
    tri_rows: list[tuple[int, int, int]] = []
    for idx in range(counts.size):
        start = int(offsets[idx])
        c = int(counts[idx])
        if c == 3:
            tri_rows.append((int(conn[start]), int(conn[start + 1]), int(conn[start + 2])))
    if not tri_rows:
        return pts, np.zeros((0, 3), dtype=np.uint32)
    return pts, np.asarray(tri_rows, dtype=np.uint32)


def _count_degenerate_triangles(points: np.ndarray, triangles: np.ndarray) -> np.ndarray:
    """Return boolean mask of degenerate (zero-area or duplicate-vertex) triangles."""
    if triangles.shape[0] == 0:
        return np.zeros((0,), dtype=bool)
    i0 = triangles[:, 0]
    i1 = triangles[:, 1]
    i2 = triangles[:, 2]
    dup = (i0 == i1) | (i1 == i2) | (i0 == i2)
    v0 = points[i0]
    v1 = points[i1]
    v2 = points[i2]
    cross = np.cross(v1 - v0, v2 - v0)
    area = 0.5 * np.linalg.norm(cross, axis=1)
    return dup | (area <= DEGENERATE_TRIANGLE_AREA_EPSILON_MM2) | ~np.isfinite(area)


def _filter_non_degenerate_polydata(polydata: Any) -> Any:
    """Remove any remaining degenerate triangles from a vtkPolyData."""
    import vtk
    from vtkmodules.util import numpy_support

    pts, tris = _extract_triangles_from_polydata(polydata)
    if tris.shape[0] == 0:
        return polydata
    degen_mask = _count_degenerate_triangles(pts, tris)
    if not np.any(degen_mask):
        return polydata

    kept = tris[~degen_mask]
    cleaned = vtk.vtkPolyData()
    cleaned.SetPoints(polydata.GetPoints())

    cells = vtk.vtkCellArray()
    if kept.shape[0] > 0:
        offsets = np.arange(0, kept.shape[0] * 3 + 1, 3, dtype=np.int64)
        conn = kept.astype(np.int64, copy=False).ravel(order="C")
        vtk_offsets = numpy_support.numpy_to_vtk(offsets, deep=True, array_type=vtk.VTK_ID_TYPE)
        vtk_conn = numpy_support.numpy_to_vtk(conn, deep=True, array_type=vtk.VTK_ID_TYPE)
        cells.SetData(vtk_offsets, vtk_conn)
    cleaned.SetPolys(cells)

    # Remove orphaned points after triangle removal
    clean_orphans = vtk.vtkCleanPolyData()
    clean_orphans.SetInputData(cleaned)
    clean_orphans.PointMergingOff()
    clean_orphans.ConvertLinesToPointsOff()
    clean_orphans.ConvertPolysToLinesOff()
    clean_orphans.ConvertStripsToPolysOff()
    clean_orphans.Update()
    return clean_orphans.GetOutput()


def _write_vtp_atomic(target: pathlib.Path, polydata: Any) -> tuple[str, int]:
    import vtk

    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    try:
        writer = vtk.vtkXMLPolyDataWriter()
        writer.SetFileName(str(tmp_path))
        writer.SetInputData(polydata)
        writer.SetDataModeToBinary()
        ok = writer.Write()
        if ok != 1:
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "VTK failed to write VTP surface file.",
            )
        os.replace(tmp_path, target)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)

    raw = target.read_bytes()
    return _sha256_bytes(raw), len(raw)


def _compute_surface_sha256(vertices_bytes: bytes, indices_bytes: bytes) -> str:
    h = hashlib.sha256()
    h.update(b"ms-surface-v1\n")
    h.update(len(vertices_bytes).to_bytes(8, "little"))
    h.update(vertices_bytes)
    h.update(len(indices_bytes).to_bytes(8, "little"))
    h.update(indices_bytes)
    return h.hexdigest()


def reconstruct_surface_from_mask_array(
    *,
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    segment_number: int = 1,
    segment_label: str = "Segment_1",
    source_mask_sha256: str | None = None,
    out_dir: pathlib.Path | None = None,
    iso_value: float = 0.5,
    pad_background_voxels: int = 1,
) -> dict[str, Any]:
    """Reconstruct a patient-LPS 3D surface from a binary ZYX uint8 mask array."""
    import vtk
    from vtkmodules.util import numpy_support

    if not isinstance(segment_number, int) or isinstance(segment_number, bool) or segment_number < 1:
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "segmentNumber must be an integer >= 1.",
        )
    if not isinstance(segment_label, str) or not segment_label.strip():
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "segmentLabel must be a non-empty string.",
        )
    if not isinstance(iso_value, (int, float)) or isinstance(iso_value, bool) or not math.isfinite(float(iso_value)) or not (0.0 < float(iso_value) < 1.0):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "isoValue must be a finite number strictly between 0 and 1.",
        )
    if (
        not isinstance(pad_background_voxels, int)
        or isinstance(pad_background_voxels, bool)
        or not (1 <= pad_background_voxels <= 4)
    ):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "padBackgroundVoxels must be an integer between 1 and 4.",
        )

    try:
        validated_grid = validate_regular_grid(grid)
    except GeometryValidationError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated_grid["dimensionsXYZ"]]
    if mask_zyx.shape != (nz, ny, nx):
        raise SurfaceReconstructionError(
            "SPATIAL_MISMATCH",
            f"Mask ZYX shape {list(mask_zyx.shape)} does not match grid dimensionsZYX {[nz, ny, nx]}.",
            details={
                "maskShapeZYX": list(mask_zyx.shape),
                "expectedShapeZYX": [nz, ny, nx],
            },
        )

    binary_mask = (mask_zyx > 0).astype(np.uint8, copy=False)
    mask_bytes_sha = source_mask_sha256 or _sha256_bytes(np.ascontiguousarray(binary_mask).tobytes())

    v2w = np.asarray(validated_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    linear_3x3 = v2w[:3, :3]
    origin_lps = v2w[:3, 3]
    det = float(np.linalg.det(linear_3x3))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "Grid voxelToWorld 3x3 linear block is singular.",
        )
    voxel_volume_mm3 = abs(det)
    det_sign = 1 if det > 0.0 else -1

    mask_voxel_count = int(np.count_nonzero(binary_mask))
    mask_volume_mm3 = mask_voxel_count * voxel_volume_mm3
    mask_volume_ml = mask_volume_mm3 / 1000.0
    vtk_version = str(vtk.vtkVersion.GetVTKVersion())

    if mask_voxel_count == 0:
        empty_poly = vtk.vtkPolyData()
        empty_verts = b""
        empty_norms = b""
        empty_indices = b""
        surface_sha256 = _compute_surface_sha256(empty_verts, empty_indices)

        files_meta: dict[str, Any] | None = None
        if out_dir is not None:
            vtp_sha, vtp_len = _write_vtp_atomic(out_dir / "surface.vtp", empty_poly)
            v_sha = _atomic_write_bytes(out_dir / "vertices.f32.bin", empty_verts)
            n_sha = _atomic_write_bytes(out_dir / "normals.f32.bin", empty_norms)
            i_sha = _atomic_write_bytes(out_dir / "indices.u32.bin", empty_indices)
            files_meta = {
                "vtpRelativePath": "surface.vtp",
                "vtpSha256": vtp_sha,
                "vtpByteLength": vtp_len,
                "verticesRelativePath": "vertices.f32.bin",
                "verticesSha256": v_sha,
                "verticesByteLength": 0,
                "normalsRelativePath": "normals.f32.bin",
                "normalsSha256": n_sha,
                "normalsByteLength": 0,
                "indicesRelativePath": "indices.u32.bin",
                "indicesSha256": i_sha,
                "indicesByteLength": 0,
                "manifestRelativePath": "surface-manifest.json",
            }

        result: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "status": "ok",
            "algorithm": "vtkFlyingEdges3D",
            "vtkVersion": vtk_version,
            "isoValue": float(iso_value),
            "segmentNumber": segment_number,
            "segmentLabel": segment_label.strip(),
            "spatial": validated_grid["spatial"],
            "sourceGrid": validated_grid,
            "sourceMaskSha256": mask_bytes_sha,
            "maskVoxelCount": 0,
            "maskVolumeMm3": 0.0,
            "maskVolumeMl": 0.0,
            "emptyMask": True,
            "cropGeometry": None,
            "vertexCount": 0,
            "triangleCount": 0,
            "rawDegenerateTriangleCount": 0,
            "degenerateTriangleCount": 0,
            "boundsLPS": None,
            "surfaceEnclosedVolumeMm3": 0.0,
            "surfaceEnclosedVolumeMl": 0.0,
            "surfaceAreaMm2": 0.0,
            "volumeMeasurementNote": VOLUME_MEASUREMENT_NOTE,
            "surfaceSha256": surface_sha256,
            "files": files_meta,
        }
        if out_dir is not None:
            _atomic_write_json(out_dir / "surface-manifest.json", result)
        return result

    # 1. Tight half-open crop in XYZ
    z_any = np.any(binary_mask, axis=(1, 2))
    y_any = np.any(binary_mask, axis=(0, 2))
    x_any = np.any(binary_mask, axis=(0, 1))
    z_idx = np.flatnonzero(z_any)
    y_idx = np.flatnonzero(y_any)
    x_idx = np.flatnonzero(x_any)
    x0, x1 = int(x_idx[0]), int(x_idx[-1]) + 1
    y0, y1 = int(y_idx[0]), int(y_idx[-1]) + 1
    z0, z1 = int(z_idx[0]), int(z_idx[-1]) + 1

    touched_boundary = bool(
        x0 == 0 or y0 == 0 or z0 == 0 or x1 == nx or y1 == ny or z1 == nz
    )

    cropped = binary_mask[z0:z1, y0:y1, x0:x1]
    pad = int(pad_background_voxels)
    padded = np.ascontiguousarray(
        np.pad(cropped, pad_width=pad, mode="constant", constant_values=0),
        dtype=np.uint8,
    )
    p_dz, p_dy, p_dx = padded.shape

    padded_offset = [x0 - pad, y0 - pad, z0 - pad]
    padded_origin_lps = origin_lps + linear_3x3 @ np.array(padded_offset, dtype=np.float64)

    padded_v2w = v2w.copy()
    padded_v2w[:3, 3] = padded_origin_lps

    # Decompose linear block into positive axis spacings & 3x3 unit direction matrix
    col_norms = [float(np.linalg.norm(linear_3x3[:, c])) for c in range(3)]
    direction_3x3 = np.column_stack(
        [linear_3x3[:, c] / col_norms[c] for c in range(3)]
    )

    # 2. Extract 0.5 isosurface via vtkFlyingEdges3D in padded local index coordinates
    vtk_img = vtk.vtkImageData()
    vtk_img.SetDimensions(p_dx, p_dy, p_dz)
    vtk_img.SetOrigin(0.0, 0.0, 0.0)
    vtk_img.SetSpacing(1.0, 1.0, 1.0)
    vtk_scalars = numpy_support.numpy_to_vtk(
        padded.ravel(order="C"),
        deep=True,
        array_type=vtk.VTK_UNSIGNED_CHAR,
    )
    vtk_img.GetPointData().SetScalars(vtk_scalars)

    flying_edges = vtk.vtkFlyingEdges3D()
    flying_edges.SetInputData(vtk_img)
    flying_edges.SetValue(0, float(iso_value))
    flying_edges.ComputeNormalsOff()
    flying_edges.ComputeGradientsOff()
    flying_edges.InterpolateAttributesOff()
    flying_edges.Update()

    # 3. Map vertices cleanly into patient world LPS mm via exact 4x4 padded_v2w affine
    vtk_mat = vtk.vtkMatrix4x4()
    for r in range(4):
        for c in range(4):
            vtk_mat.SetElement(r, c, float(padded_v2w[r, c]))
    vtk_tf = vtk.vtkTransform()
    vtk_tf.SetMatrix(vtk_mat)

    transform_filter = vtk.vtkTransformFilter()
    transform_filter.SetInputConnection(flying_edges.GetOutputPort())
    transform_filter.SetTransform(vtk_tf)
    transform_filter.SetOutputPointsPrecision(vtk.vtkAlgorithm.DOUBLE_PRECISION)
    transform_filter.Update()
    world_poly = transform_filter.GetPolyDataOutput()

    # Preserve right-handed outward triangle winding when affine has negative determinant
    if det_sign < 0:
        reverse_sense = vtk.vtkReverseSense()
        reverse_sense.SetInputData(world_poly)
        reverse_sense.ReverseCellsOn()
        reverse_sense.ReverseNormalsOff()
        reverse_sense.Update()
        world_poly = reverse_sense.GetOutput()

    # Count degenerate triangles prior to cleaning
    raw_pts, raw_tris = _extract_triangles_from_polydata(world_poly)
    raw_degenerate_count = int(np.count_nonzero(_count_degenerate_triangles(raw_pts, raw_tris)))

    # 4. Clean duplicate vertices, enforce pure triangles, drop any degenerate triangles
    cleaner = vtk.vtkCleanPolyData()
    cleaner.SetInputData(world_poly)
    cleaner.PointMergingOn()
    cleaner.ToleranceIsAbsoluteOn()
    cleaner.SetAbsoluteTolerance(1e-6)
    cleaner.ConvertLinesToPointsOff()
    cleaner.ConvertPolysToLinesOff()
    cleaner.ConvertStripsToPolysOff()
    cleaner.Update()

    triangulator = vtk.vtkTriangleFilter()
    triangulator.SetInputConnection(cleaner.GetOutputPort())
    triangulator.PassVertsOff()
    triangulator.PassLinesOff()
    triangulator.Update()

    cleaned_poly = _filter_non_degenerate_polydata(triangulator.GetOutput())

    # 5. Compute smooth consistent outward vertex normals in LPS mm
    normals_filter = vtk.vtkPolyDataNormals()
    normals_filter.SetInputData(cleaned_poly)
    normals_filter.ComputePointNormalsOn()
    normals_filter.ComputeCellNormalsOff()
    normals_filter.SplittingOff()
    normals_filter.ConsistencyOn()
    normals_filter.AutoOrientNormalsOn()
    normals_filter.NonManifoldTraversalOn()
    normals_filter.Update()
    final_poly = normals_filter.GetOutput()

    final_pts_f64, final_tris_u32 = _extract_triangles_from_polydata(final_poly)
    final_degenerate_count = int(
        np.count_nonzero(_count_degenerate_triangles(final_pts_f64, final_tris_u32))
    )

    vtk_normals = final_poly.GetPointData().GetNormals()
    if vtk_normals is not None and vtk_normals.GetNumberOfTuples() == final_pts_f64.shape[0]:
        final_normals_f32 = np.ascontiguousarray(
            numpy_support.vtk_to_numpy(vtk_normals),
            dtype="<f4",
        ).reshape((-1, 3))
    else:
        final_normals_f32 = np.zeros((final_pts_f64.shape[0], 3), dtype="<f4")
        if final_normals_f32.shape[0] > 0:
            final_normals_f32[:, 2] = 1.0

    # 6. Surface enclosed volume & surface area (distinct from authoritative mask voxel volume)
    mass_props = vtk.vtkMassProperties()
    mass_props.SetInputData(final_poly)
    mass_props.Update()
    surface_enclosed_vol_mm3 = float(mass_props.GetVolume()) if final_tris_u32.shape[0] > 0 else 0.0
    if not math.isfinite(surface_enclosed_vol_mm3) or surface_enclosed_vol_mm3 < 0.0:
        surface_enclosed_vol_mm3 = 0.0
    surface_area_mm2 = float(mass_props.GetSurfaceArea()) if final_tris_u32.shape[0] > 0 else 0.0
    if not math.isfinite(surface_area_mm2) or surface_area_mm2 < 0.0:
        surface_area_mm2 = 0.0

    bounds_lps: dict[str, list[float]] | None = None
    if final_pts_f64.shape[0] > 0:
        min_lps = np.min(final_pts_f64, axis=0)
        max_lps = np.max(final_pts_f64, axis=0)
        bounds_lps = {
            "minLPS": _round_list([float(v) for v in min_lps], 6),
            "maxLPS": _round_list([float(v) for v in max_lps], 6),
        }

    vertices_f32 = np.ascontiguousarray(final_pts_f64, dtype="<f4")
    indices_u32 = np.ascontiguousarray(final_tris_u32, dtype="<u4")

    vertices_bytes = vertices_f32.tobytes()
    normals_bytes = final_normals_f32.tobytes()
    indices_bytes = indices_u32.tobytes()
    surface_sha256 = _compute_surface_sha256(vertices_bytes, indices_bytes)

    files_meta = None
    if out_dir is not None:
        vtp_sha, vtp_len = _write_vtp_atomic(out_dir / "surface.vtp", final_poly)
        v_sha = _atomic_write_bytes(out_dir / "vertices.f32.bin", vertices_bytes)
        n_sha = _atomic_write_bytes(out_dir / "normals.f32.bin", normals_bytes)
        i_sha = _atomic_write_bytes(out_dir / "indices.u32.bin", indices_bytes)
        files_meta = {
            "vtpRelativePath": "surface.vtp",
            "vtpSha256": vtp_sha,
            "vtpByteLength": vtp_len,
            "verticesRelativePath": "vertices.f32.bin",
            "verticesSha256": v_sha,
            "verticesByteLength": len(vertices_bytes),
            "normalsRelativePath": "normals.f32.bin",
            "normalsSha256": n_sha,
            "normalsByteLength": len(normals_bytes),
            "indicesRelativePath": "indices.u32.bin",
            "indicesSha256": i_sha,
            "indicesByteLength": len(indices_bytes),
            "manifestRelativePath": "surface-manifest.json",
        }

    result = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "algorithm": "vtkFlyingEdges3D",
        "vtkVersion": vtk_version,
        "isoValue": float(iso_value),
        "segmentNumber": segment_number,
        "segmentLabel": segment_label.strip(),
        "spatial": validated_grid["spatial"],
        "sourceGrid": validated_grid,
        "sourceMaskSha256": mask_bytes_sha,
        "maskVoxelCount": mask_voxel_count,
        "maskVolumeMm3": _norm_zero(round(mask_volume_mm3, 6)),
        "maskVolumeMl": _norm_zero(round(mask_volume_ml, 6)),
        "emptyMask": False,
        "cropGeometry": {
            "croppedOffsetXYZ": [x0, y0, z0],
            "croppedDimensionsXYZ": [x1 - x0, y1 - y0, z1 - z0],
            "paddedOffsetXYZ": padded_offset,
            "paddedDimensionsXYZ": [p_dx, p_dy, p_dz],
            "padBackgroundVoxels": pad,
            "paddedOriginLPS": _round_list([float(v) for v in padded_origin_lps], 6),
            "spacingMm": _round_list(col_norms, 8),
            "directionMatrix": _round_list([float(v) for v in direction_3x3.ravel(order="C")], 8),
            "affineDeterminantSign": det_sign,
            "touchedGridBoundary": touched_boundary,
        },
        "vertexCount": int(final_pts_f64.shape[0]),
        "triangleCount": int(final_tris_u32.shape[0]),
        "rawDegenerateTriangleCount": raw_degenerate_count,
        "degenerateTriangleCount": final_degenerate_count,
        "boundsLPS": bounds_lps,
        "surfaceEnclosedVolumeMm3": _norm_zero(round(surface_enclosed_vol_mm3, 6)),
        "surfaceEnclosedVolumeMl": _norm_zero(round(surface_enclosed_vol_mm3 / 1000.0, 6)),
        "surfaceAreaMm2": _norm_zero(round(surface_area_mm2, 6)),
        "volumeMeasurementNote": VOLUME_MEASUREMENT_NOTE,
        "surfaceSha256": surface_sha256,
        "files": files_meta,
    }

    if out_dir is not None:
        _atomic_write_json(out_dir / "surface-manifest.json", result)

    return result


def reconstruct_surface_from_decoded_dir(
    *,
    decoded_dir: str | pathlib.Path,
    segment_number: int,
    out_dir: str | pathlib.Path | None = None,
    allowed_root: str | pathlib.Path | None = None,
    iso_value: float = 0.5,
    pad_background_voxels: int = 1,
) -> dict[str, Any]:
    """Load a decoded M0 segment mask + CT RegularGrid and reconstruct its VTK LPS surface."""
    resolved_decoded = _resolve_path(decoded_dir, allowed_root=allowed_root, label="decodedDir")
    if not resolved_decoded.is_dir():
        raise SurfaceReconstructionError(
            "RESOURCE_NOT_FOUND",
            "decodedDir does not exist or is not a directory.",
        )

    resolved_out: pathlib.Path | None = None
    if out_dir is not None:
        resolved_out = _resolve_path(out_dir, allowed_root=allowed_root, label="outDir")

    ct_manifest_path = resolved_decoded / "ct-manifest.json"
    seg_manifest_path = resolved_decoded / "seg-manifest.json"
    if not ct_manifest_path.is_file() or not seg_manifest_path.is_file():
        raise SurfaceReconstructionError(
            "RESOURCE_NOT_FOUND",
            "decodedDir must contain ct-manifest.json and seg-manifest.json.",
        )

    try:
        ct_manifest = json.loads(ct_manifest_path.read_text(encoding="utf-8"))
        seg_manifest = json.loads(seg_manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "Failed to parse decoded manifest JSON files.",
            details={"errorType": type(exc).__name__},
        ) from exc

    grid = ct_manifest.get("grid")
    segments = seg_manifest.get("segments")
    if not isinstance(segments, list):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "seg-manifest.json is missing a valid segments list.",
        )

    target_seg = next(
        (s for s in segments if isinstance(s, dict) and s.get("segmentNumber") == segment_number),
        None,
    )
    if target_seg is None:
        raise SurfaceReconstructionError(
            "RESOURCE_NOT_FOUND",
            f"Segment number {segment_number} was not found in seg-manifest.json.",
            details={"segmentNumber": segment_number},
        )

    rel_mask_path = target_seg.get("relativeMaskPath")
    if not isinstance(rel_mask_path, str) or not rel_mask_path.strip():
        raise SurfaceReconstructionError(
            "RESOURCE_NOT_FOUND",
            f"Segment {segment_number} has no relativeMaskPath in seg-manifest.json.",
        )

    mask_path = _resolve_path(
        resolved_decoded / rel_mask_path,
        allowed_root=resolved_decoded,
        label="maskPath",
    )
    if not mask_path.is_file():
        raise SurfaceReconstructionError(
            "RESOURCE_NOT_FOUND",
            f"Mask binary for segment {segment_number} does not exist.",
        )

    return reconstruct_surface_from_mask_file(
        mask_path=mask_path,
        grid=grid,
        segment_number=segment_number,
        segment_label=str(target_seg.get("segmentLabel") or f"Segment_{segment_number}"),
        out_dir=resolved_out,
        allowed_root=allowed_root,
        iso_value=iso_value,
        pad_background_voxels=pad_background_voxels,
    )


def reconstruct_surface_from_mask_file(
    *,
    mask_path: str | pathlib.Path,
    grid: dict[str, Any],
    segment_number: int = 1,
    segment_label: str = "Segment_1",
    out_dir: str | pathlib.Path | None = None,
    allowed_root: str | pathlib.Path | None = None,
    iso_value: float = 0.5,
    pad_background_voxels: int = 1,
) -> dict[str, Any]:
    """Load a raw ZYX uint8 mask file and reconstruct its patient-LPS VTK surface."""
    resolved_mask = _resolve_path(mask_path, allowed_root=allowed_root, label="maskPath")
    if not resolved_mask.is_file():
        raise SurfaceReconstructionError(
            "RESOURCE_NOT_FOUND",
            "maskPath does not exist or is not a file.",
        )

    resolved_out: pathlib.Path | None = None
    if out_dir is not None:
        resolved_out = _resolve_path(out_dir, allowed_root=allowed_root, label="outDir")

    try:
        validated_grid = validate_regular_grid(grid)
    except GeometryValidationError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated_grid["dimensionsXYZ"]]
    expected_bytes = nx * ny * nz
    raw_bytes = resolved_mask.read_bytes()
    if len(raw_bytes) != expected_bytes:
        raise SurfaceReconstructionError(
            "SPATIAL_MISMATCH",
            f"Mask byte length {len(raw_bytes)} does not match grid voxel count {expected_bytes}.",
            details={
                "actualByteLength": len(raw_bytes),
                "expectedByteLength": expected_bytes,
            },
        )

    mask_zyx = np.frombuffer(raw_bytes, dtype=np.uint8).reshape((nz, ny, nx))
    return reconstruct_surface_from_mask_array(
        mask_zyx=mask_zyx,
        grid=validated_grid,
        segment_number=segment_number,
        segment_label=segment_label,
        source_mask_sha256=_sha256_bytes(raw_bytes),
        out_dir=resolved_out,
        iso_value=iso_value,
        pad_background_voxels=pad_background_voxels,
    )


def run_reconstruct_surface_operation(payload: Any) -> dict[str, Any]:
    """Execute worker operation `spatial.reconstructSurface`."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    if not isinstance(payload, dict):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "spatial.reconstructSurface payload must be a JSON object.",
        )

    allowed_root = payload.get("allowedRoot")
    if allowed_root is not None and (not isinstance(allowed_root, str) or not allowed_root.strip()):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "allowedRoot must be a non-empty string when provided.",
        )

    out_dir = payload.get("outDir")
    if out_dir is not None and (not isinstance(out_dir, str) or not out_dir.strip()):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "outDir must be a non-empty string when provided.",
        )

    iso_value = payload.get("isoValue", 0.5)
    pad_background_voxels = payload.get("padBackgroundVoxels", 1)

    decoded_dir = payload.get("decodedDir")
    mask_path = payload.get("maskPath")
    grid = payload.get("grid")

    if decoded_dir is not None:
        if not isinstance(decoded_dir, str) or not decoded_dir.strip():
            raise SurfaceReconstructionError(
                "INVALID_ARGUMENT",
                "decodedDir must be a non-empty string.",
            )
        seg_num = payload.get("segmentNumber")
        if not isinstance(seg_num, int) or isinstance(seg_num, bool) or seg_num < 1:
            raise SurfaceReconstructionError(
                "INVALID_ARGUMENT",
                "segmentNumber (integer >= 1) is required when using decodedDir.",
            )
        return reconstruct_surface_from_decoded_dir(
            decoded_dir=decoded_dir,
            segment_number=seg_num,
            out_dir=out_dir,
            allowed_root=allowed_root,
            iso_value=iso_value,
            pad_background_voxels=pad_background_voxels,
        )

    if mask_path is not None and grid is not None:
        if not isinstance(mask_path, str) or not mask_path.strip():
            raise SurfaceReconstructionError(
                "INVALID_ARGUMENT",
                "maskPath must be a non-empty string.",
            )
        seg_num = payload.get("segmentNumber", 1)
        seg_label = payload.get("segmentLabel", f"Segment_{seg_num}")
        return reconstruct_surface_from_mask_file(
            mask_path=mask_path,
            grid=grid,
            segment_number=seg_num,
            segment_label=seg_label,
            out_dir=out_dir,
            allowed_root=allowed_root,
            iso_value=iso_value,
            pad_background_voxels=pad_background_voxels,
        )

    raise SurfaceReconstructionError(
        "INVALID_ARGUMENT",
        "Provide either (decodedDir + segmentNumber) or (maskPath + grid).",
    )
