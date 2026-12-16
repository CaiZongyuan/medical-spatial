"""Comprehensive unit, geometric ground-truth, VTK parity & CRLM-CT-1005 tests for spatial_distance (MS-50)."""

from __future__ import annotations

import json
import math
import pathlib
import sys
import time

import numpy as np
import pytest

from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.spatial_distance import (
    SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
    SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
    SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
    SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID,
    SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
    SpatialDistanceError,
    compute_surface_distance_arrays,
    run_spatial_distance_point_operation,
    run_spatial_distance_surface_operation,
)
from medical_spatial_engine.surface_reconstruct import pack_surface_binary_geometry


def _write_vtp_f64(path: pathlib.Path, verts: np.ndarray, tris: np.ndarray) -> pathlib.Path:
    import vtk
    from vtkmodules.util import numpy_support

    poly = vtk.vtkPolyData()
    pts = vtk.vtkPoints()
    pts.SetData(numpy_support.numpy_to_vtk(np.ascontiguousarray(verts, dtype=np.float64), deep=True))
    poly.SetPoints(pts)

    cells = vtk.vtkCellArray()
    if tris.shape[0] > 0:
        offsets = np.arange(0, tris.shape[0] * 3 + 1, 3, dtype=np.int64)
        conn = np.ascontiguousarray(tris, dtype=np.int64).ravel()
        cells.SetData(
            numpy_support.numpy_to_vtk(offsets, deep=True, array_type=vtk.VTK_ID_TYPE),
            numpy_support.numpy_to_vtk(conn, deep=True, array_type=vtk.VTK_ID_TYPE),
        )
    poly.SetPolys(cells)

    writer = vtk.vtkXMLPolyDataWriter()
    writer.SetFileName(str(path))
    writer.SetInputData(poly)
    writer.SetDataModeToBinary()
    assert writer.Write() == 1
    return path


def _write_msbg_f32(path: pathlib.Path, verts: np.ndarray, tris: np.ndarray) -> pathlib.Path:
    verts_f32 = np.ascontiguousarray(verts, dtype="<f4")
    normals_f32 = np.zeros_like(verts_f32)
    normals_f32[:, 2] = 1.0
    tris_u32 = np.ascontiguousarray(tris, dtype="<u4")
    raw = pack_surface_binary_geometry(verts_f32, normals_f32, tris_u32)
    path.write_bytes(raw)
    return path


def _brute_force_point_to_mesh_distance(pt: np.ndarray, verts: np.ndarray, tris: np.ndarray) -> float:
    """Independent VTK cell-locator point-to-surface distance for post-condition verification."""
    import vtk
    from vtkmodules.util import numpy_support

    poly = vtk.vtkPolyData()
    pts = vtk.vtkPoints()
    pts.SetData(numpy_support.numpy_to_vtk(np.ascontiguousarray(verts, dtype=np.float64), deep=True))
    poly.SetPoints(pts)
    cells = vtk.vtkCellArray()
    offsets = np.arange(0, tris.shape[0] * 3 + 1, 3, dtype=np.int64)
    conn = np.ascontiguousarray(tris, dtype=np.int64).ravel()
    cells.SetData(
        numpy_support.numpy_to_vtk(offsets, deep=True, array_type=vtk.VTK_ID_TYPE),
        numpy_support.numpy_to_vtk(conn, deep=True, array_type=vtk.VTK_ID_TYPE),
    )
    poly.SetPolys(cells)

    locator = vtk.vtkCellLocator()
    locator.SetDataSet(poly)
    locator.BuildLocator()
    closest = [0.0, 0.0, 0.0]
    cell_id = vtk.reference(0)
    sub_id = vtk.reference(0)
    dist2 = vtk.reference(0.0)
    locator.FindClosestPoint(pt.tolist(), closest, cell_id, sub_id, dist2)
    return math.sqrt(max(0.0, float(dist2)))


class TestPointDistanceAndSlicerT2Parity:
    def test_hand_computed_5mm_and_slicer_t2_transform_parity(self, tmp_path: pathlib.Path) -> None:
        # Slicer T2 canonical case (docs/research/slicer.md):
        # RAS (2,3,4) & (5,7,4) -> LPS (-2,-3,4) & (-5,-7,4)
        # Apply translate(-10,0,0) then rotateZ(+90 deg) -> LPS (3,-12,4) & (7,-15,4), distance = 5.0 mm
        out_dir = tmp_path / "pt-out"
        out_dir.mkdir()

        raw_res = run_spatial_distance_point_operation(
            {
                "schemaVersion": 1,
                "pointA": [-2.0, -3.0, 4.0],
                "pointB": [-5.0, -7.0, 4.0],
                "frameIdA": "frame-slicer-t2",
                "frameIdB": "frame-slicer-t2",
                "labelA": "F1_Pre",
                "labelB": "F2_Pre",
                "outputDir": str(out_dir),
                "allowedOutputRoot": str(tmp_path),
            }
        )
        assert raw_res["distanceMm"] == pytest.approx(5.0, abs=1e-12)
        assert raw_res["pointA"] == [-2.0, -3.0, 4.0]
        assert raw_res["pointB"] == [-5.0, -7.0, 4.0]
        assert raw_res["deltaLPS"] == [-3.0, -4.0, 0.0]
        assert raw_res["midpointLPS"] == [-3.5, -5.0, 4.0]
        assert raw_res["isCoincident"] is False
        assert raw_res["isApproximation"] is False
        assert raw_res["algorithmId"] == SPATIAL_DISTANCE_POINT_ALGORITHM_ID
        assert raw_res["algorithmVersion"] == SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION
        assert raw_res["unit"] == "mm"
        assert raw_res["coordinateSystem"] == "LPS"
        assert (out_dir / raw_res["stagedResultFileName"]).is_file()

        # Post-transform endpoints via protocol dispatch (ensuring interactive pool lazy isolation)
        tx_out_dir = tmp_path / "pt-tx-out"
        tx_out_dir.mkdir()
        resp, should_exit = handle_message(
            {
                "schemaVersion": 1,
                "id": "dist-pt-1",
                "type": "operation",
                "operation": "spatial.distancePoint",
                "payload": {
                    "schemaVersion": 1,
                    "pointA": [3.0, -12.0, 4.0],
                    "pointB": [7.0, -15.0, 4.0],
                    "frameIdA": "frame-slicer-t2-world",
                    "frameIdB": "frame-slicer-t2-world",
                    "labelA": "F1_World",
                    "labelB": "F2_World",
                    "outputDir": str(tx_out_dir),
                    "allowedOutputRoot": str(tmp_path),
                },
            }
        )
        assert should_exit is False
        assert resp["ok"] is True
        r = resp["result"]
        assert r["distanceMm"] == pytest.approx(5.0, abs=1e-12)
        assert r["pointA"] == [3.0, -12.0, 4.0]
        assert r["pointB"] == [7.0, -15.0, 4.0]
        assert r["deltaLPS"] == [4.0, -3.0, 0.0]

    def test_coincident_points_zero_distance(self, tmp_path: pathlib.Path) -> None:
        res = run_spatial_distance_point_operation(
            {
                "schemaVersion": 1,
                "pointA": [12.5, -44.25, 108.75],
                "pointB": [12.5, -44.25, 108.75],
                "frameIdA": "frame-1",
                "frameIdB": "frame-1",
                "labelA": "P1",
                "labelB": "P2",
                "outputDir": str(tmp_path),
                "allowedOutputRoot": str(tmp_path),
            }
        )
        assert res["distanceMm"] == 0.0
        assert res["isCoincident"] is True
        assert res["deltaLPS"] == [0.0, 0.0, 0.0]
        assert res["midpointLPS"] == [12.5, -44.25, 108.75]

    def test_point_frame_mismatch_and_invalid_coords_rejected(self, tmp_path: pathlib.Path) -> None:
        with pytest.raises(SpatialDistanceError) as exc_info:
            run_spatial_distance_point_operation(
                {
                    "schemaVersion": 1,
                    "pointA": [0.0, 0.0, 0.0],
                    "pointB": [5.0, 0.0, 0.0],
                    "frameIdA": "frame-a",
                    "frameIdB": "frame-b",
                    "outputDir": str(tmp_path),
                }
            )
        assert exc_info.value.code == "SPATIAL_MISMATCH"
        assert exc_info.value.details["reason"] == "FRAME_ID_MISMATCH"

        with pytest.raises(SpatialDistanceError) as exc_unreg:
            run_spatial_distance_point_operation(
                {
                    "schemaVersion": 1,
                    "pointA": [0.0, 0.0, 0.0],
                    "pointB": [5.0, 0.0, 0.0],
                    "frameIdA": "",
                    "frameIdB": "frame-a",
                    "outputDir": str(tmp_path),
                }
            )
        assert exc_unreg.value.code == "SPATIAL_MISMATCH"
        assert exc_unreg.value.details["reason"] == "UNREGISTERED_REFERENCE_FRAME"

        with pytest.raises(SpatialDistanceError) as exc_nan:
            run_spatial_distance_point_operation(
                {
                    "schemaVersion": 1,
                    "pointA": [float("nan"), 0.0, 0.0],
                    "pointB": [5.0, 0.0, 0.0],
                    "frameIdA": "frame-a",
                    "frameIdB": "frame-a",
                    "outputDir": str(tmp_path),
                }
            )
        assert exc_nan.value.code == "INVALID_ARGUMENT"
        assert exc_nan.value.details["reason"] == "NON_FINITE_COORDINATE"


class TestContinuousSurfaceDistanceGeometry:
    def test_parallel_planes_known_separation_axis_and_oblique(self) -> None:
        # Axis-aligned parallel squares on z = 10.0 and z = 17.5 -> exact separation 7.5 mm
        verts_a = np.array(
            [[0.0, 0.0, 10.0], [10.0, 0.0, 10.0], [10.0, 10.0, 10.0], [0.0, 10.0, 10.0]],
            dtype=np.float64,
        )
        tris_a = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.uint32)
        verts_b = verts_a.copy()
        verts_b[:, 2] = 17.5
        tris_b = tris_a.copy()

        res = compute_surface_distance_arrays(verts_a, tris_a, verts_b, tris_b)
        assert res["distanceMm"] == pytest.approx(7.5, abs=1e-9)
        assert res["surfacesIntersect"] is False
        assert res["pointA"][2] == pytest.approx(10.0, abs=1e-9)
        assert res["pointB"][2] == pytest.approx(17.5, abs=1e-9)
        assert np.linalg.norm(np.array(res["pointB"]) - np.array(res["pointA"])) == pytest.approx(
            7.5, abs=1e-9
        )

        # Oblique parallel planes: rotate by 35 deg around X, 25 deg around Y, offset along rotated normal by 4.25 mm
        ax, ay = math.radians(35.0), math.radians(25.0)
        Rx = np.array(
            [[1, 0, 0], [0, math.cos(ax), -math.sin(ax)], [0, math.sin(ax), math.cos(ax)]],
            dtype=np.float64,
        )
        Ry = np.array(
            [[math.cos(ay), 0, math.sin(ay)], [0, 1, 0], [-math.sin(ay), 0, math.cos(ay)]],
            dtype=np.float64,
        )
        R = Ry @ Rx
        normal = R @ np.array([0.0, 0.0, 1.0])
        ob_a = (verts_a @ R.T) + np.array([5.0, -3.0, 2.0])
        ob_b = ob_a + 4.25 * normal[None, :]
        res_ob = compute_surface_distance_arrays(ob_a, tris_a, ob_b, tris_b)
        assert res_ob["distanceMm"] == pytest.approx(4.25, abs=1e-9)
        assert np.linalg.norm(
            np.array(res_ob["pointB"]) - np.array(res_ob["pointA"])
        ) == pytest.approx(4.25, abs=1e-9)

    def test_closest_point_strictly_inside_triangle_interior(self) -> None:
        # Large triangle on z = 0; apex of second mesh hovers strictly above interior point (1.5, -2.0, 0.0) at height 3.25 mm
        # Nearest vertex of A is > 10 mm away; nearest edge of A is > 7.9 mm away.
        verts_a = np.array(
            [[-10.0, -10.0, 0.0], [10.0, -10.0, 0.0], [0.0, 10.0, 0.0]],
            dtype=np.float64,
        )
        tris_a = np.array([[0, 1, 2]], dtype=np.uint32)

        verts_b = np.array(
            [[1.5, -2.0, 3.25], [2.5, -1.0, 8.0], [0.5, -3.0, 8.0]],
            dtype=np.float64,
        )
        tris_b = np.array([[0, 1, 2]], dtype=np.uint32)

        exact = compute_surface_distance_arrays(
            verts_a, tris_a, verts_b, tris_b, approximation_mode="exact-continuous-triangle"
        )
        assert exact["distanceMm"] == pytest.approx(3.25, abs=1e-9)
        assert exact["pointA"] == pytest.approx([1.5, -2.0, 0.0], abs=1e-9)
        assert exact["pointB"] == pytest.approx([1.5, -2.0, 3.25], abs=1e-9)
        assert exact["featureA"] == "face-interior"
        assert exact["featureB"] == "vertex"
        assert exact["triangleIndexA"] == 0
        assert exact["triangleIndexB"] == 0
        # All 3 barycentric coordinates strictly inside (0, 1) and sum to 1
        bA = exact["barycentricA"]
        assert sum(bA) == pytest.approx(1.0, abs=1e-9)
        assert all(0.05 < w < 0.9 for w in bA)
        reconstructed_pA = (
            bA[0] * verts_a[0] + bA[1] * verts_a[1] + bA[2] * verts_a[2]
        )
        assert reconstructed_pA == pytest.approx([1.5, -2.0, 0.0], abs=1e-9)

        # Compare against declared approximate vertex-sampled mode:
        approx = compute_surface_distance_arrays(
            verts_a, tris_a, verts_b, tris_b, approximation_mode="vertex-sampled-approx"
        )
        # Vertex-only overestimates (~10.9 mm vs exact 3.25 mm), but error bound rigorously covers exact distance!
        assert approx["distanceMm"] > 10.0
        assert approx["maxErrorBoundMm"] > 0.0
        assert approx["distanceMm"] - approx["maxErrorBoundMm"] <= exact["distanceMm"] <= approx["distanceMm"]

    def test_skew_edge_to_edge_interior_closest_points(self) -> None:
        # Edge of A along X-axis at z = 0 from (-5, 0, 0) to (5, 0, 0), triangle extends downward to z = -5
        # Edge of B along Y-axis at z = 2.75 from (0, -5, 2.75) to (0, 5, 2.75), triangle extends upward to z = 8
        verts_a = np.array(
            [[-5.0, 0.0, 0.0], [5.0, 0.0, 0.0], [0.0, 0.0, -5.0]],
            dtype=np.float64,
        )
        tris_a = np.array([[0, 1, 2]], dtype=np.uint32)
        verts_b = np.array(
            [[0.0, -5.0, 2.75], [0.0, 5.0, 2.75], [0.0, 0.0, 8.0]],
            dtype=np.float64,
        )
        tris_b = np.array([[0, 1, 2]], dtype=np.uint32)

        res = compute_surface_distance_arrays(verts_a, tris_a, verts_b, tris_b)
        assert res["distanceMm"] == pytest.approx(2.75, abs=1e-9)
        assert res["pointA"] == pytest.approx([0.0, 0.0, 0.0], abs=1e-9)
        assert res["pointB"] == pytest.approx([0.0, 0.0, 2.75], abs=1e-9)
        assert res["featureA"] == "edge"
        assert res["featureB"] == "edge"

    def test_intersecting_surfaces_transverse_piercing_zero_distance(self) -> None:
        # Triangle A lies in z = 0; Triangle B's vertical edge pierces strictly through A's interior at (1.0, -1.0, 0.0)
        # Note: NO vertex of A is inside B, NO vertex of B is inside A, and NO edges touch!
        verts_a = np.array(
            [[-6.0, -6.0, 0.0], [6.0, -6.0, 0.0], [0.0, 6.0, 0.0]],
            dtype=np.float64,
        )
        tris_a = np.array([[0, 1, 2]], dtype=np.uint32)
        verts_b = np.array(
            [[1.0, -1.0, -5.0], [1.0, -1.0, 5.0], [12.0, -1.0, 0.0]],
            dtype=np.float64,
        )
        tris_b = np.array([[0, 1, 2]], dtype=np.uint32)

        res = compute_surface_distance_arrays(verts_a, tris_a, verts_b, tris_b)
        assert res["distanceMm"] == 0.0
        assert res["surfacesIntersect"] is True
        # Intersection segment is [(1.0, -1.0, 0.0), (3.5, -1.0, 0.0)]; verify point lies on BOTH triangles!
        assert res["pointA"] == pytest.approx(res["pointB"], abs=1e-9)
        assert res["pointA"][1] == pytest.approx(-1.0, abs=1e-9)
        assert res["pointA"][2] == pytest.approx(0.0, abs=1e-9)
        assert 1.0 - 1e-9 <= res["pointA"][0] <= 3.5 + 1e-9
        bA = res["barycentricA"]
        bB = res["barycentricB"]
        assert sum(bA) == pytest.approx(1.0, abs=1e-9)
        assert sum(bB) == pytest.approx(1.0, abs=1e-9)
        assert (bA[0] * verts_a[0] + bA[1] * verts_a[1] + bA[2] * verts_a[2]) == pytest.approx(
            res["pointA"], abs=1e-9
        )
        assert (bB[0] * verts_b[0] + bB[1] * verts_b[1] + bB[2] * verts_b[2]) == pytest.approx(
            res["pointB"], abs=1e-9
        )

    def test_empty_degenerate_and_budget_diagnostics_via_worker(self, tmp_path: pathlib.Path) -> None:
        valid_v = np.array([[0.0, 0.0, 0.0], [4.0, 0.0, 0.0], [0.0, 4.0, 0.0]], dtype=np.float64)
        valid_t = np.array([[0, 1, 2]], dtype=np.uint32)
        valid_msbg = _write_msbg_f32(tmp_path / "valid.msbg", valid_v, valid_t)

        # 1. Empty mesh (0 triangles)
        empty_msbg = _write_msbg_f32(
            tmp_path / "empty.msbg",
            np.zeros((0, 3), dtype=np.float64),
            np.zeros((0, 3), dtype=np.uint32),
        )
        out1 = tmp_path / "out1"
        out1.mkdir()
        with pytest.raises(SpatialDistanceError) as exc_empty:
            run_spatial_distance_surface_operation(
                {
                    "schemaVersion": 1,
                    "meshA": {
                        "mesh": {"id": "m-a", "revision": 1},
                        "label": "A",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-1",
                        "expectedVertexCount": 0,
                        "expectedTriangleCount": 0,
                        "vtpPath": None,
                        "binaryGeometryPath": str(empty_msbg),
                    },
                    "meshB": {
                        "mesh": {"id": "m-b", "revision": 1},
                        "label": "B",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-2",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(valid_msbg),
                    },
                    "approximationMode": "exact-continuous-triangle",
                    "outputDir": str(out1),
                    "allowedRoot": str(tmp_path),
                }
            )
        assert exc_empty.value.code == "INVALID_ARGUMENT"
        assert exc_empty.value.details["reason"] == "EMPTY_SURFACE_MESH"

        # 2. Non-finite vertices (NaN)
        nan_v = np.array([[float("nan"), 0.0, 0.0], [4.0, 0.0, 0.0], [0.0, 4.0, 0.0]], dtype=np.float64)
        nan_msbg = _write_msbg_f32(tmp_path / "nan.msbg", nan_v, valid_t)
        with pytest.raises(SpatialDistanceError) as exc_nan:
            run_spatial_distance_surface_operation(
                {
                    "schemaVersion": 1,
                    "meshA": {
                        "mesh": {"id": "m-a", "revision": 1},
                        "label": "A",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-1",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(nan_msbg),
                    },
                    "meshB": {
                        "mesh": {"id": "m-b", "revision": 1},
                        "label": "B",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-2",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(valid_msbg),
                    },
                    "approximationMode": "exact-continuous-triangle",
                    "outputDir": str(out1),
                    "allowedRoot": str(tmp_path),
                }
            )
        assert exc_nan.value.code == "INVALID_ARGUMENT"
        assert exc_nan.value.details["reason"] == "DEGENERATE_MESH_NON_FINITE_VERTICES"

        # 3. Zero-area / collinear degenerate triangle
        collinear_v = np.array([[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [4.0, 0.0, 0.0]], dtype=np.float64)
        collinear_msbg = _write_msbg_f32(tmp_path / "collinear.msbg", collinear_v, valid_t)
        with pytest.raises(SpatialDistanceError) as exc_degen:
            run_spatial_distance_surface_operation(
                {
                    "schemaVersion": 1,
                    "meshA": {
                        "mesh": {"id": "m-a", "revision": 1},
                        "label": "A",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-1",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(collinear_msbg),
                    },
                    "meshB": {
                        "mesh": {"id": "m-b", "revision": 1},
                        "label": "B",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-2",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(valid_msbg),
                    },
                    "approximationMode": "exact-continuous-triangle",
                    "outputDir": str(out1),
                    "allowedRoot": str(tmp_path),
                }
            )
        assert exc_degen.value.code == "INVALID_ARGUMENT"
        assert exc_degen.value.details["reason"] == "DEGENERATE_MESH_TRIANGLES"

        # 4. Out-of-bounds vertex index
        oob_t = np.array([[0, 1, 99]], dtype=np.uint32)
        oob_msbg = _write_msbg_f32(tmp_path / "oob.msbg", valid_v, oob_t)
        with pytest.raises(SpatialDistanceError) as exc_oob:
            run_spatial_distance_surface_operation(
                {
                    "schemaVersion": 1,
                    "meshA": {
                        "mesh": {"id": "m-a", "revision": 1},
                        "label": "A",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-1",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(oob_msbg),
                    },
                    "meshB": {
                        "mesh": {"id": "m-b", "revision": 1},
                        "label": "B",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-2",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(valid_msbg),
                    },
                    "approximationMode": "exact-continuous-triangle",
                    "outputDir": str(out1),
                    "allowedRoot": str(tmp_path),
                }
            )
        assert exc_oob.value.code == "CORRUPT_ASSET"
        assert exc_oob.value.details["reason"] == "DEGENERATE_MESH_INVALID_INDICES"

        # 5. Pre-allocation memory budget rejection (LIMIT_EXCEEDED, 0 staged files)
        out_budget = tmp_path / "out-budget"
        out_budget.mkdir()
        with pytest.raises(SpatialDistanceError) as exc_lim:
            run_spatial_distance_surface_operation(
                {
                    "schemaVersion": 1,
                    "meshA": {
                        "mesh": {"id": "m-a", "revision": 1},
                        "label": "A",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-1",
                        "expectedVertexCount": 500_000,
                        "expectedTriangleCount": 1_000_000,
                        "vtpPath": None,
                        "binaryGeometryPath": str(valid_msbg),
                    },
                    "meshB": {
                        "mesh": {"id": "m-b", "revision": 1},
                        "label": "B",
                        "frameId": "frame-1",
                        "meshRole": "formal",
                        "segmentId": "seg-2",
                        "expectedVertexCount": 500_000,
                        "expectedTriangleCount": 1_000_000,
                        "vtpPath": None,
                        "binaryGeometryPath": str(valid_msbg),
                    },
                    "approximationMode": "exact-continuous-triangle",
                    "outputDir": str(out_budget),
                    "allowedRoot": str(tmp_path),
                    "limits": {
                        "maxMemoryBytes": 64 * 1024 * 1024,
                        "reservedInteractiveBytes": 16 * 1024 * 1024,
                    },
                }
            )
        assert exc_lim.value.code == "LIMIT_EXCEEDED"
        assert exc_lim.value.details["reason"] == "RESOURCE_BUDGET_EXCEEDED"
        assert list(out_budget.iterdir()) == []

    def test_vtp_f64_vs_msbg_f32_surface_distance_operation(self, tmp_path: pathlib.Path) -> None:
        verts_a = np.array(
            [[-10.0, -10.0, 0.0], [10.0, -10.0, 0.0], [0.0, 10.0, 0.0]],
            dtype=np.float64,
        )
        tris_a = np.array([[0, 1, 2]], dtype=np.uint32)
        verts_b = np.array(
            [[1.25, -2.5, 4.125], [2.25, -1.5, 9.0], [0.25, -3.5, 9.0]],
            dtype=np.float64,
        )
        tris_b = np.array([[0, 1, 2]], dtype=np.uint32)

        vtp_a = _write_vtp_f64(tmp_path / "a.vtp", verts_a, tris_a)
        vtp_b = _write_vtp_f64(tmp_path / "b.vtp", verts_b, tris_b)
        out_dir = tmp_path / "out-vtp"
        out_dir.mkdir()

        res = run_spatial_distance_surface_operation(
            {
                "schemaVersion": 1,
                "meshA": {
                    "mesh": {"id": "mesh-a", "revision": 1},
                    "label": "PlaneA",
                    "frameId": "frame-vtp",
                    "meshRole": "formal",
                    "segmentId": "seg-a",
                    "expectedVertexCount": 3,
                    "expectedTriangleCount": 1,
                    "vtpPath": str(vtp_a),
                    "binaryGeometryPath": None,
                },
                "meshB": {
                    "mesh": {"id": "mesh-b", "revision": 1},
                    "label": "TipB",
                    "frameId": "frame-vtp",
                    "meshRole": "formal",
                    "segmentId": "seg-b",
                    "expectedVertexCount": 3,
                    "expectedTriangleCount": 1,
                    "vtpPath": str(vtp_b),
                    "binaryGeometryPath": None,
                },
                "approximationMode": "exact-continuous-triangle",
                "outputDir": str(out_dir),
                "allowedRoot": str(tmp_path),
            }
        )
        assert res["algorithmId"] == SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID
        assert res["algorithmVersion"] == SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION
        assert res["distanceMm"] == pytest.approx(4.125, abs=1e-9)
        assert res["pointA"] == pytest.approx([1.25, -2.5, 0.0], abs=1e-9)
        assert res["pointB"] == pytest.approx([1.25, -2.5, 4.125], abs=1e-9)
        assert res["featureA"] == "face-interior"
        assert res["featureB"] == "vertex"
        assert res["meshAGeometrySourceFormat"] == "vtp"
        assert res["meshAVertexPrecisionBits"] == 64
        assert res["isApproximation"] is False
        assert res["maxErrorBoundMm"] == 0.0
        staged = out_dir / res["stagedResultFileName"]
        assert staged.is_file()
        loaded = json.loads(staged.read_text("utf-8"))
        assert loaded["distanceMm"] == pytest.approx(4.125, abs=1e-9)


class TestRealCrlmClinicalSurfaceDistanceParity:
    def test_crlm_ct_1005_liver_to_tumor1_surface_distance(self, tmp_path: pathlib.Path) -> None:
        repo_root = pathlib.Path(__file__).resolve().parents[5]
        surfaces_root = repo_root / ".scratch" / "data" / "m0-surfaces"
        liver_vtp = surfaces_root / "segment_1" / "surface.vtp"
        tumor_vtp = surfaces_root / "segment_5" / "surface.vtp"
        if not liver_vtp.is_file() or not tumor_vtp.is_file():
            pytest.skip("Read-only TCIA CRLM-CT-1005 m0-surfaces cache not present on host.")

        out_exact = tmp_path / "crlm-exact"
        out_exact.mkdir()
        t0 = time.perf_counter()
        exact = run_spatial_distance_surface_operation(
            {
                "schemaVersion": 1,
                "meshA": {
                    "mesh": {"id": "crlm-liver", "revision": 1},
                    "label": "Liver",
                    "frameId": "frame-crlm-1005",
                    "meshRole": "formal",
                    "segmentId": "seg-1-liver",
                    "expectedVertexCount": 141278,
                    "expectedTriangleCount": 282552,
                    "vtpPath": str(liver_vtp),
                    "binaryGeometryPath": None,
                },
                "meshB": {
                    "mesh": {"id": "crlm-tumor1", "revision": 1},
                    "label": "Tumor_1",
                    "frameId": "frame-crlm-1005",
                    "meshRole": "formal",
                    "segmentId": "seg-5-tumor-1",
                    "expectedVertexCount": 15420,
                    "expectedTriangleCount": 30836,
                    "vtpPath": str(tumor_vtp),
                    "binaryGeometryPath": None,
                },
                "approximationMode": "exact-continuous-triangle",
                "outputDir": str(out_exact),
                "allowedInputRoot": str(surfaces_root),
                "allowedOutputRoot": str(tmp_path),
            }
        )
        elapsed_exact = time.perf_counter() - t0
        assert elapsed_exact < 30.0
        assert exact["meshATriangleCount"] == 282552
        assert exact["meshBTriangleCount"] == 30836
        assert exact["isApproximation"] is False
        assert exact["distanceMm"] >= 0.0

        # Cross-verify endpoints independently using VTK vtkCellLocator against both meshes!
        from medical_spatial_engine.spatial_distance import _load_vtp_mesh

        verts_l, tris_l, _, _ = _load_vtp_mesh(liver_vtp, side="meshA")
        verts_t, tris_t, _, _ = _load_vtp_mesh(tumor_vtp, side="meshB")
        p_a = np.array(exact["pointA"], dtype=np.float64)
        p_b = np.array(exact["pointB"], dtype=np.float64)

        # 1. p_a must lie on Liver surface and p_b must lie on Tumor_1 surface (error <= 1e-6 mm)
        assert _brute_force_point_to_mesh_distance(p_a, verts_l, tris_l) <= 1e-6
        assert _brute_force_point_to_mesh_distance(p_b, verts_t, tris_t) <= 1e-6
        # 2. Euclidean distance between endpoints equals reported distanceMm
        assert float(np.linalg.norm(p_b - p_a)) == pytest.approx(exact["distanceMm"], abs=1e-9)
        # 3. Independent VTK vtkCellLocator from EVERY Tumor_1 vertex to Liver must be >= exact distanceMm!
        #    (Since exact continuous distance is the global minimum over ALL points on both surfaces)
        import vtk
        from vtkmodules.util import numpy_support

        poly_l = vtk.vtkPolyData()
        pts_l = vtk.vtkPoints()
        pts_l.SetData(numpy_support.numpy_to_vtk(verts_l, deep=True))
        poly_l.SetPoints(pts_l)
        cells_l = vtk.vtkCellArray()
        offs_l = np.arange(0, tris_l.shape[0] * 3 + 1, 3, dtype=np.int64)
        cells_l.SetData(
            numpy_support.numpy_to_vtk(offs_l, deep=True, array_type=vtk.VTK_ID_TYPE),
            numpy_support.numpy_to_vtk(tris_l.astype(np.int64).ravel(), deep=True, array_type=vtk.VTK_ID_TYPE),
        )
        poly_l.SetPolys(cells_l)
        loc_l = vtk.vtkCellLocator()
        loc_l.SetDataSet(poly_l)
        loc_l.BuildLocator()

        vtk_min_d2 = float("inf")
        closest = [0.0, 0.0, 0.0]
        cid, sid, d2_ref = vtk.reference(0), vtk.reference(0), vtk.reference(0.0)
        for v in verts_t:
            loc_l.FindClosestPoint(v.tolist(), closest, cid, sid, d2_ref)
            if float(d2_ref) < vtk_min_d2:
                vtk_min_d2 = float(d2_ref)
        vtk_min_dist = math.sqrt(max(0.0, vtk_min_d2))
        # Exact continuous distance must be <= VTK vertex-to-face minimum distance!
        assert exact["distanceMm"] <= vtk_min_dist + 1e-6

        # 4. Also verify declared approximate vertex-sampled mode obeys rigorous error bound!
        out_approx = tmp_path / "crlm-approx"
        out_approx.mkdir()
        approx = run_spatial_distance_surface_operation(
            {
                "schemaVersion": 1,
                "meshA": {
                    "mesh": {"id": "crlm-liver", "revision": 1},
                    "label": "Liver",
                    "frameId": "frame-crlm-1005",
                    "meshRole": "formal",
                    "segmentId": "seg-1-liver",
                    "expectedVertexCount": 141278,
                    "expectedTriangleCount": 282552,
                    "vtpPath": str(liver_vtp),
                    "binaryGeometryPath": None,
                },
                "meshB": {
                    "mesh": {"id": "crlm-tumor1", "revision": 1},
                    "label": "Tumor_1",
                    "frameId": "frame-crlm-1005",
                    "meshRole": "formal",
                    "segmentId": "seg-5-tumor-1",
                    "expectedVertexCount": 15420,
                    "expectedTriangleCount": 30836,
                    "vtpPath": str(tumor_vtp),
                    "binaryGeometryPath": None,
                },
                "approximationMode": "vertex-sampled-approx",
                "outputDir": str(out_approx),
                "allowedInputRoot": str(surfaces_root),
                "allowedOutputRoot": str(tmp_path),
            }
        )
        assert approx["algorithmId"] == SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID
        assert approx["isApproximation"] is True
        assert approx["distanceMm"] >= exact["distanceMm"] - 1e-9
        assert approx["distanceLowerBoundMm"] <= exact["distanceMm"] + 1e-9
        assert exact["distanceMm"] <= approx["distanceUpperBoundMm"] + 1e-9


class TestInteractiveLazyIsolationCancelAndBruteForceParity:
    def test_interactive_subprocess_point_distance_zero_heavy_imports(
        self, tmp_path: pathlib.Path
    ) -> None:
        import subprocess

        out_dir = tmp_path / "sub-pt-out"
        out_dir.mkdir()
        req1 = json.dumps(
            {
                "schemaVersion": 1,
                "id": "pt-1",
                "type": "operation",
                "operation": "spatial.distancePoint",
                "payload": {
                    "schemaVersion": 1,
                    "pointA": [3.0, -12.0, 4.0],
                    "pointB": [7.0, -15.0, 4.0],
                    "frameIdA": "frame-sub",
                    "frameIdB": "frame-sub",
                    "labelA": "A",
                    "labelB": "B",
                    "outputDir": str(out_dir),
                    "allowedOutputRoot": str(tmp_path),
                },
            }
        )
        req2 = json.dumps({"schemaVersion": 1, "id": "probe-1", "type": "probe"})
        req3 = json.dumps({"schemaVersion": 1, "id": "bye", "type": "shutdown"})
        proc = subprocess.run(
            [sys.executable, "-m", "medical_spatial_engine.worker"],
            input=f"{req1}\n{req2}\n{req3}\n",
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        assert len(lines) == 3
        assert lines[0]["ok"] is True
        assert lines[0]["result"]["distanceMm"] == pytest.approx(5.0, abs=1e-12)
        assert lines[1]["ok"] is True
        assert lines[1]["loadedHeavyModules"] == []

    def test_surface_distance_cancel_sentinel_leaves_zero_staged_files(
        self, tmp_path: pathlib.Path
    ) -> None:
        verts_a = np.array([[0.0, 0.0, 0.0], [5.0, 0.0, 0.0], [0.0, 5.0, 0.0]], dtype=np.float64)
        tris_a = np.array([[0, 1, 2]], dtype=np.uint32)
        verts_b = verts_a + np.array([0.0, 0.0, 4.0])
        msbg_a = _write_msbg_f32(tmp_path / "ca.msbg", verts_a, tris_a)
        msbg_b = _write_msbg_f32(tmp_path / "cb.msbg", verts_b, tris_a)
        out_dir = tmp_path / "cancel-out"
        out_dir.mkdir()
        (out_dir / ".ms-cancel").write_text("cancel", encoding="utf-8")

        resp, _ = handle_message(
            {
                "schemaVersion": 1,
                "id": "cancel-1",
                "type": "operation",
                "operation": "spatial.distanceSurface",
                "payload": {
                    "schemaVersion": 1,
                    "meshA": {
                        "mesh": {"id": "ma", "revision": 1},
                        "label": "A",
                        "frameId": "f1",
                        "meshRole": "formal",
                        "segmentId": "s1",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(msbg_a),
                    },
                    "meshB": {
                        "mesh": {"id": "mb", "revision": 1},
                        "label": "B",
                        "frameId": "f1",
                        "meshRole": "formal",
                        "segmentId": "s2",
                        "expectedVertexCount": 3,
                        "expectedTriangleCount": 1,
                        "vtpPath": None,
                        "binaryGeometryPath": str(msbg_b),
                    },
                    "approximationMode": "exact-continuous-triangle",
                    "outputDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            }
        )
        assert resp["ok"] is False
        assert resp["error"]["code"] == "CANCELLED"
        assert not (out_dir / "spatial-distance-result.json").exists()

    def test_dual_bvh_matches_brute_force_all_pairs_on_random_nonconvex_meshes(self) -> None:
        from medical_spatial_engine.spatial_distance import _triangle_triangle_closest_batch

        rng = np.random.default_rng(20261215)
        # Build two random 40-triangle non-convex meshes separated in 3D space
        def _random_mesh(center: np.ndarray, n_tris: int) -> tuple[np.ndarray, np.ndarray]:
            verts_list = []
            tris_list = []
            for k in range(n_tris):
                base = center + rng.uniform(-5.0, 5.0, size=(3,))
                v0 = base
                v1 = base + np.array([1.2, 0.3, -0.4]) + rng.uniform(-0.3, 0.3, size=(3,))
                v2 = base + np.array([-0.2, 1.4, 0.5]) + rng.uniform(-0.3, 0.3, size=(3,))
                idx = k * 3
                verts_list.extend([v0, v1, v2])
                tris_list.append([idx, idx + 1, idx + 2])
            return np.asarray(verts_list, dtype=np.float64), np.asarray(tris_list, dtype=np.uint32)

        va, ta = _random_mesh(np.array([0.0, 0.0, 0.0]), 40)
        vb, tb = _random_mesh(np.array([11.5, 2.0, -1.5]), 40)

        bvh_res = compute_surface_distance_arrays(va, ta, vb, tb)

        # Independent exhaustive all-pairs (40 x 40 = 1600 triangle pairs) brute force
        ia, ib = np.meshgrid(np.arange(40), np.arange(40), indexing="ij")
        ia_f, ib_f = ia.ravel(), ib.ravel()
        d2, _pA, _pB, _bA, _bB = _triangle_triangle_closest_batch(
            va[ta[ia_f, 0]],
            va[ta[ia_f, 1]],
            va[ta[ia_f, 2]],
            vb[tb[ib_f, 0]],
            vb[tb[ib_f, 1]],
            vb[tb[ib_f, 2]],
        )
        bf_dist = math.sqrt(max(0.0, float(np.min(d2))))
        assert bvh_res["distanceMm"] == pytest.approx(bf_dist, abs=1e-12)

