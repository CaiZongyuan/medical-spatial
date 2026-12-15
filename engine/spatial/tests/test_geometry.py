"""Cross-runtime geometry & SimpleITK contract tests consuming packages/contracts/vectors/geometry-v1.json."""

from __future__ import annotations

import json
import math
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from medical_spatial_engine.geometry import (
    DEFAULT_GEOMETRY_TOLERANCE_MM,
    GeometryValidationError,
    compare_grids,
    euclidean_distance_3d,
    generate_anisotropic_phantom_array,
    run_geometry_probe,
    validate_regular_grid,
)

VECTORS_PATH = (
    Path(__file__).resolve().parents[3]
    / "packages"
    / "contracts"
    / "vectors"
    / "geometry-v1.json"
)
VECTORS: dict[str, Any] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))

WINDOWS_PATH_RE = re.compile(r"[A-Za-z]:\\")
POSIX_HOME_RE = re.compile(r"/(Users|home)/[^/\s]+")


def _run_worker(messages: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], str, int]:
    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.worker"],
        input="\n".join(json.dumps(m) for m in messages) + "\n",
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    responses = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    return responses, proc.stderr, proc.returncode


def test_stdio_worker_geometry_probe_matches_vectors_and_simpleitk() -> None:
    phantom = VECTORS["anisotropicPhantomCase"]
    t2 = VECTORS["t2LandmarkCases"]
    block = VECTORS["t2SolidBlock"]

    request_payload = {
        "schemaVersion": 1,
        "grid": phantom["grid"],
        "voxelIndicesXYZ": phantom["voxelIndicesXYZ"],
        "subgrid": phantom["subgrid"],
        "subgridVoxelIndicesXYZ": phantom["subgridVoxelIndicesXYZ"],
        "compareGrid": VECTORS["gridComparisonCases"]["sameFrameDifferentSpacing"],
        "spatialReferences": VECTORS["spatialReferences"],
        "landmarkCases": [
            {
                "name": t2["orderA_translateThenRotate"]["name"],
                "pointsRAS": t2["pointsRAS"],
                "transformsRAS": [t2["translatePlus10X"], t2["rotatePlus90Z"]],
            },
            {
                "name": t2["orderB_rotateThenTranslate"]["name"],
                "pointsRAS": t2["pointsRAS"],
                "transformsRAS": [t2["rotatePlus90Z"], t2["translatePlus10X"]],
            },
        ],
        "solidBlock": {
            "dimensionsXYZ": block["dimensionsXYZ"],
            "spacingMm": block["spacingMm"],
        },
        "samplePhantom": True,
    }

    responses, stderr, returncode = _run_worker(
        [
            {
                "schemaVersion": 1,
                "id": "geo-1",
                "type": "operation",
                "operation": "geometry.probe",
                "payload": request_payload,
            },
            {"schemaVersion": 1, "id": "bye-1", "type": "shutdown"},
        ]
    )

    assert returncode == 0, stderr
    assert len(responses) == 2
    res = responses[0]
    assert res["ok"] is True
    assert res["operation"] == "geometry.probe"

    # Zero local path leaks in public JSONL output
    raw_out = json.dumps(res)
    assert not WINDOWS_PATH_RE.search(raw_out)
    assert not POSIX_HOME_RE.search(raw_out)

    data = res["result"]
    assert data["runtime"] == "python"
    assert math.isclose(data["voxelVolumeMm3"], phantom["expectedVoxelVolumeMm3"], rel_tol=0, abs_tol=1e-12)
    assert data["arrayDescriptor"] == phantom["expectedArrayDescriptor"]

    # Check every parent point against hand calculations + SimpleITK
    sitk = data["simpleItk"]
    assert sitk["applicable"] is True
    assert sitk["sizeXYZ"] == phantom["grid"]["dimensionsXYZ"]
    assert sitk["maxDiscrepancyVsAffineMm"] <= DEFAULT_GEOMETRY_TOLERANCE_MM

    for idx, expected in enumerate(phantom["expectedPoints"]):
        pt = data["points"][idx]
        sitk_pt = sitk["points"][idx]
        assert euclidean_distance_3d(pt["worldLPS"], expected["worldLPS"]) <= 1e-12
        assert euclidean_distance_3d(sitk_pt["worldLPS"], expected["worldLPS"]) <= 1e-12
        assert euclidean_distance_3d(pt["roundtripIndexXYZ"], expected["indexXYZ"]) <= 1e-12
        assert pt["roundtripErrorMm"] <= DEFAULT_GEOMETRY_TOLERANCE_MM
        assert sitk_pt["roundtripErrorMm"] <= DEFAULT_GEOMETRY_TOLERANCE_MM
        assert pt["flatOffsetZYX"] == expected["flatOffsetZYX"]
        assert pt["phantomValue"] == expected["phantomValue"]
        assert sitk_pt["pixelValue"] == expected["phantomValue"]

    # Check subgrid origin, world LPS correspondence, and SimpleITK pixel parity
    sub = data["subgrid"]
    sub_origin = [
        sub["grid"]["voxelToWorld"][3],
        sub["grid"]["voxelToWorld"][7],
        sub["grid"]["voxelToWorld"][11],
    ]
    assert euclidean_distance_3d(sub_origin, phantom["expectedSubgridOriginLPS"]) <= 1e-12

    for idx, expected in enumerate(phantom["expectedSubgridPoints"]):
        pt = sub["points"][idx]
        sitk_pt = sitk["subgridPoints"][idx]
        assert euclidean_distance_3d(pt["worldLPS"], expected["worldLPS"]) <= 1e-12
        assert euclidean_distance_3d(sitk_pt["worldLPS"], expected["worldLPS"]) <= 1e-12
        assert pt["roundtripErrorMm"] <= DEFAULT_GEOMETRY_TOLERANCE_MM
        assert sitk_pt["roundtripErrorMm"] <= DEFAULT_GEOMETRY_TOLERANCE_MM
        assert pt["flatOffsetZYX"] == expected["flatOffsetZYX"]
        assert pt["phantomValue"] == expected["phantomValue"]
        assert sitk_pt["pixelValue"] == expected["phantomValue"]

    # Check grid comparison
    assert data["gridComparison"]["relation"] == "same-frame-different-grid"
    assert data["gridComparison"]["sameFrame"] is True

    # Check non-patient spatial references
    assert data["spatialReferenceChecks"] == [
        {"kind": "patient", "isPatientLPS": True, "coordinateSystem": "LPS", "unit": "mm"},
        {"kind": "slide", "isPatientLPS": False, "coordinateSystem": "level0-pixel", "unit": "pixel"},
        {"kind": "image-pixel", "isPatientLPS": False, "coordinateSystem": "pixel", "unit": "pixel"},
    ]

    # Check T2 Slicer landmark transform order A vs B
    order_a, order_b = data["landmarkResults"]
    assert euclidean_distance_3d(order_a["worldLPS"][0], [3.0, -12.0, 4.0]) <= 1e-12
    assert euclidean_distance_3d(order_a["worldLPS"][1], [7.0, -15.0, 4.0]) <= 1e-12
    assert math.isclose(order_a["pairwiseDistanceMm"], 5.0, abs_tol=1e-12)

    assert euclidean_distance_3d(order_b["worldLPS"][0], [-7.0, -2.0, 4.0]) <= 1e-12
    assert euclidean_distance_3d(order_b["worldLPS"][1], [-3.0, -5.0, 4.0]) <= 1e-12
    assert math.isclose(order_b["pairwiseDistanceMm"], 5.0, abs_tol=1e-12)

    discrepancy = euclidean_distance_3d(order_a["worldLPS"][0], order_b["worldLPS"][0])
    assert math.isclose(
        discrepancy,
        t2["orderB_rotateThenTranslate"]["expectedPositionDiscrepancyVsOrderAMm"],
        abs_tol=1e-12,
    )
    assert discrepancy > DEFAULT_GEOMETRY_TOLERANCE_MM

    # Check T2 solid block volume via both analytical formula and SimpleITK LabelShapeStatistics
    assert data["solidBlockResult"]["voxelCount"] == block["expectedVoxelCount"]
    assert math.isclose(data["solidBlockResult"]["volumeMm3"], block["expectedVolumeMm3"], abs_tol=1e-12)
    assert math.isclose(data["solidBlockResult"]["volumeMl"], block["expectedVolumeMl"], abs_tol=1e-12)
    assert sitk["solidBlockVoxelCount"] == block["expectedVoxelCount"]
    assert math.isclose(sitk["solidBlockVolumeMm3"], block["expectedVolumeMm3"], abs_tol=1e-12)


def test_oblique_rotated_flipped_grid_and_grid_comparisons() -> None:
    oblique = VECTORS["obliqueRotatedFlippedCase"]
    result = run_geometry_probe(
        {
            "schemaVersion": 1,
            "grid": oblique["grid"],
            "voxelIndicesXYZ": oblique["voxelIndicesXYZ"],
            "samplePhantom": True,
        }
    )
    assert math.isclose(result["voxelVolumeMm3"], oblique["expectedVoxelVolumeMm3"], abs_tol=1e-12)
    assert result["simpleItk"]["applicable"] is True
    assert result["simpleItk"]["maxDiscrepancyVsAffineMm"] <= DEFAULT_GEOMETRY_TOLERANCE_MM

    for idx, expected in enumerate(oblique["expectedPoints"]):
        pt = result["points"][idx]
        sitk_pt = result["simpleItk"]["points"][idx]
        assert euclidean_distance_3d(pt["worldLPS"], expected["worldLPS"]) <= 1e-12
        assert euclidean_distance_3d(sitk_pt["worldLPS"], expected["worldLPS"]) <= 1e-12
        assert pt["flatOffsetZYX"] == expected["flatOffsetZYX"]
        assert pt["phantomValue"] == expected["phantomValue"]
        assert sitk_pt["pixelValue"] == expected["phantomValue"]

    # Grid comparisons: same-grid, same-frame-different-grid, different-frame
    base = VECTORS["anisotropicPhantomCase"]["grid"]
    assert compare_grids(base, base)["relation"] == "same-grid"
    assert (
        compare_grids(base, VECTORS["gridComparisonCases"]["sameFrameAxisUnflipped"])["relation"]
        == "same-frame-different-grid"
    )
    assert (
        compare_grids(base, VECTORS["gridComparisonCases"]["differentFrameSameAffine"])["relation"]
        == "different-frame"
    )


def test_version_compatibility_and_pre_allocation_rejections() -> None:
    # Forward-compatible additive v1 field is preserved
    additive = validate_regular_grid(
        VECTORS["versionCompatibilityCases"]["forwardCompatibleAdditiveV1"]
    )
    assert additive["futureAdditiveField"] == "v1.1-extra-metadata"

    # Breaking schemaVersion: 2 fails with UNSUPPORTED_SCHEMA_VERSION via worker stdio too
    responses, _stderr, returncode = _run_worker(
        [
            {
                "schemaVersion": 2,
                "id": "bad-ver-1",
                "type": "operation",
                "operation": "geometry.probe",
                "payload": {},
            },
            {"schemaVersion": 1, "id": "bye-2", "type": "shutdown"},
        ]
    )
    assert returncode == 0
    assert responses[0]["ok"] is False
    assert responses[0]["error"]["code"] == "UNSUPPORTED_SCHEMA_VERSION"
    assert "schemaVersion 1" in responses[0]["error"]["suggestions"][0]

    # Every invalid vector in geometry-v1.json must fail BEFORE allocation via worker stdio
    worker_messages = [
        {
            "schemaVersion": 1,
            "id": f"invalid-{idx}",
            "type": "operation",
            "operation": "geometry.probe",
            "payload": {
                "schemaVersion": 1,
                "grid": case["grid"],
                "voxelIndicesXYZ": [[0, 0, 0]],
                "samplePhantom": True,
            },
        }
        for idx, case in enumerate(VECTORS["invalidGridCases"])
    ]
    worker_messages.append({"schemaVersion": 1, "id": "bye-3", "type": "shutdown"})

    inv_responses, _stderr, rc = _run_worker(worker_messages)
    assert rc == 0
    for idx, case in enumerate(VECTORS["invalidGridCases"]):
        resp = inv_responses[idx]
        assert resp["ok"] is False, case["name"]
        assert resp["error"]["code"] == case["expectedCode"], case["name"]

    # Non-finite NaN / Inf floats in Python fail BEFORE allocation
    base_grid = VECTORS["anisotropicPhantomCase"]["grid"]
    for bad_scalar in (float("nan"), float("inf"), float("-inf")):
        bad_affine = list(base_grid["voxelToWorld"])
        bad_affine[0] = bad_scalar
        bad_grid = {**base_grid, "voxelToWorld": bad_affine}
        with pytest.raises(GeometryValidationError) as exc_info:
            generate_anisotropic_phantom_array(bad_grid)
        assert exc_info.value.code == "INVALID_ARGUMENT"

    # Oversized solidBlock dimensions, non-bool samplePhantom, invalid transformsRAS count,
    # and out-of-bounds subgrid fail pre-allocation via worker stdio JSONL without path leaks.
    identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    extra_checks = [
        (
            "solid_block_100k_cube",
            "LIMIT_EXCEEDED",
            {
                "schemaVersion": 1,
                "grid": base_grid,
                "voxelIndicesXYZ": [[0, 0, 0]],
                "solidBlock": {"dimensionsXYZ": [100000, 100000, 100000], "spacingMm": [1, 1, 1]},
                "samplePhantom": True,
            },
        ),
        (
            "solid_block_10m_cube",
            "LIMIT_EXCEEDED",
            {
                "schemaVersion": 1,
                "grid": base_grid,
                "voxelIndicesXYZ": [[0, 0, 0]],
                "solidBlock": {
                    "dimensionsXYZ": [10000000, 10000000, 10000000],
                    "spacingMm": [1, 1, 1],
                },
                "samplePhantom": True,
            },
        ),
        (
            "non_bool_sample_phantom",
            "INVALID_ARGUMENT",
            {
                "schemaVersion": 1,
                "grid": base_grid,
                "voxelIndicesXYZ": [[0, 0, 0]],
                "samplePhantom": "yes",
            },
        ),
        (
            "empty_transforms_ras",
            "INVALID_ARGUMENT",
            {
                "schemaVersion": 1,
                "grid": base_grid,
                "voxelIndicesXYZ": [[0, 0, 0]],
                "landmarkCases": [
                    {"name": "empty", "pointsRAS": [[0, 0, 0], [1, 0, 0]], "transformsRAS": []}
                ],
            },
        ),
        (
            "too_many_transforms_ras",
            "INVALID_ARGUMENT",
            {
                "schemaVersion": 1,
                "grid": base_grid,
                "voxelIndicesXYZ": [[0, 0, 0]],
                "landmarkCases": [
                    {
                        "name": "too-many",
                        "pointsRAS": [[0, 0, 0], [1, 0, 0]],
                        "transformsRAS": [identity] * 33,
                    }
                ],
            },
        ),
        (
            "out_of_bounds_subgrid",
            "INVALID_ARGUMENT",
            {
                "schemaVersion": 1,
                "grid": base_grid,
                "voxelIndicesXYZ": [[0, 0, 0]],
                "subgrid": {"offsetXYZ": [15, 0, 0], "dimensionsXYZ": [5, 1, 1]},
            },
        ),
    ]
    extra_messages = [
        {
            "schemaVersion": 1,
            "id": name,
            "type": "operation",
            "operation": "geometry.probe",
            "payload": payload,
        }
        for name, _code, payload in extra_checks
    ]
    extra_messages.append({"schemaVersion": 1, "id": "bye-4", "type": "shutdown"})
    extra_responses, _stderr, extra_rc = _run_worker(extra_messages)
    assert extra_rc == 0
    for idx, (name, expected_code, _payload) in enumerate(extra_checks):
        resp = extra_responses[idx]
        assert resp["ok"] is False, name
        assert resp["error"]["code"] == expected_code, name
        raw_line = json.dumps(resp)
        assert not WINDOWS_PATH_RE.search(raw_line), name
        assert not POSIX_HOME_RE.search(raw_line), name
