from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest

from medical_spatial import (
    ERROR_CODES,
    SCHEMA_VERSION,
    SERVICE_PROTOCOL_VERSION,
    ArtifactRef,
    AuthenticationError,
    ConflictError,
    JobCancelledError,
    MedicalSpatialError,
    NotFoundError,
    PermissionDeniedError,
    UpgradeRequiredError,
    ValidationError,
    WorkerError,
    check_schema_version,
    error_from_api_payload,
    linear_3x3_determinant,
    pixel_to_world_lps,
    validate_regular_grid,
    world_lps_to_pixel,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
VECTORS_DIR = REPO_ROOT / "packages" / "contracts" / "vectors"
GEOMETRY_VECTOR_PATH = VECTORS_DIR / "geometry-v1.json"
OPERATIONS_VECTOR_PATH = VECTORS_DIR / "operations-v1.json"

FORBIDDEN_HEAVY_MODULES = ("vtk", "vtkmodules", "SimpleITK", "numpy", "scipy")


def test_zero_heavy_modules_imported_by_base_sdk() -> None:
    loaded = [mod for mod in FORBIDDEN_HEAVY_MODULES if mod in sys.modules]
    assert loaded == [], f"Base Python SDK must not import heavy scientific libraries: {loaded}"


def test_shared_geometry_version_compatibility_vectors() -> None:
    assert GEOMETRY_VECTOR_PATH.is_file(), "Shared geometry-v1.json vector file must exist"
    vectors = json.loads(GEOMETRY_VECTOR_PATH.read_text(encoding="utf-8"))
    compat = vectors["versionCompatibilityCases"]

    # Additive v1 fields must be accepted and preserved (D02 forward compatibility)
    v1_payload = compat["forwardCompatibleAdditiveV1"]
    assert check_schema_version(v1_payload) == SCHEMA_VERSION
    validated = validate_regular_grid(v1_payload)
    assert validated["futureAdditiveField"] == "v1.1-extra-metadata"
    assert validated["spatial"]["futureSpatialAnnotation"] == "preserved-by-v1-reader"

    # Breaking v2 schema version must fail explicitly with UNSUPPORTED_SCHEMA_VERSION
    v2_payload = compat["unsupportedSchemaVersionV2"]
    with pytest.raises(ValidationError) as exc_info:
        validate_regular_grid(v2_payload)
    err = exc_info.value
    assert err.code == "UNSUPPORTED_SCHEMA_VERSION"
    assert err.details is not None
    assert err.details["receivedSchemaVersion"] == 2
    assert err.details["supportedSchemaVersion"] == SCHEMA_VERSION
    assert err.retryable is False
    assert len(err.suggestions) >= 1


def test_shared_invalid_grid_vectors_match_expected_codes() -> None:
    vectors = json.loads(GEOMETRY_VECTOR_PATH.read_text(encoding="utf-8"))
    cases = vectors["invalidGridCases"]
    assert len(cases) >= 8

    for case in cases:
        with pytest.raises(ValidationError) as exc_info:
            validate_regular_grid(case["grid"])
        assert exc_info.value.code == case["expectedCode"], (
            f"Vector {case['name']} expected {case['expectedCode']}, got {exc_info.value.code}"
        )


def test_shared_phantom_grid_determinant_and_volume() -> None:
    vectors = json.loads(GEOMETRY_VECTOR_PATH.read_text(encoding="utf-8"))
    for case_name in ("anisotropicPhantomCase", "obliqueRotatedFlippedCase"):
        case = vectors[case_name]
        validated = validate_regular_grid(case["grid"])
        voxel_vol = abs(linear_3x3_determinant(validated["voxelToWorld"]))
        assert math.isclose(voxel_vol, case["expectedVoxelVolumeMm3"], rel_tol=0, abs_tol=1e-12)


def test_pixel_world_lps_roundtrip_parity() -> None:
    obs = {
        "widthPx": 64,
        "heightPx": 48,
        "originLPS": [-42.5, 18.25, -105.0],
        "stepULPS": [-0.7, 0.0, 0.0],
        "stepVLPS": [0.0, 1.1, 0.0],
    }
    world = pixel_to_world_lps(obs, 12.5, 9.25)
    proj = world_lps_to_pixel(obs, world)
    assert math.isclose(proj["u"], 12.5, abs_tol=1e-12)
    assert math.isclose(proj["v"], 9.25, abs_tol=1e-12)
    assert proj["inBounds"] is True
    assert proj["planeDistanceMm"] < 1e-12


def test_artifact_ref_parse_and_validation() -> None:
    ref = ArtifactRef.parse("vol-001@3")
    assert ref == ArtifactRef(id="vol-001", revision=3)
    assert str(ref) == "vol-001@3"
    assert ref.to_dict() == {"id": "vol-001", "revision": 3}

    assert ArtifactRef.parse({"id": "seg-9", "revision": 2}) == ArtifactRef("seg-9", 2)
    assert ArtifactRef.parse(ref) is ref

    for bad in ("vol-001", "@1", "vol@", "vol@0", "vol@-2", "vol@abc"):
        with pytest.raises(ValidationError) as exc_info:
            ArtifactRef.parse(bad)
        assert exc_info.value.code == "INVALID_ARGUMENT"


def test_shared_operations_error_code_vectors_mapping() -> None:
    assert OPERATIONS_VECTOR_PATH.is_file(), "Shared operations-v1.json vector file must exist"
    vectors = json.loads(OPERATIONS_VECTOR_PATH.read_text(encoding="utf-8"))
    error_vectors = vectors["errorCodeVectors"]
    assert len(error_vectors) >= 12

    expected_type_by_code: dict[str, type[MedicalSpatialError]] = {
        "INVALID_ARGUMENT": ValidationError,
        "UNAUTHORIZED": AuthenticationError,
        "PERMISSION_DENIED": PermissionDeniedError,
        "RESOURCE_NOT_FOUND": NotFoundError,
        "CORRUPT_ASSET": ValidationError,
        "IDEMPOTENCY_CONFLICT": ConflictError,
        "REVISION_CONFLICT": ConflictError,
        "UNSUPPORTED_SCHEMA_VERSION": ValidationError,
        "UNSUPPORTED_FORMAT": ValidationError,
        "LIMIT_EXCEEDED": ValidationError,
        "WORKER_FAILED": WorkerError,
        "CANCELLED": JobCancelledError,
    }

    for vec in error_vectors:
        code = vec["code"]
        assert code in ERROR_CODES
        payload = {
            "ok": False,
            "operationId": "vector.test",
            "error": {
                "code": code,
                "message": f"Simulated {code}",
                "details": {"vector": code},
                "retryable": vec["retryable"],
                "suggestions": [f"Handle {code}"],
            },
        }
        err = error_from_api_payload(vec["httpStatus"], payload)
        assert isinstance(err, expected_type_by_code[code])
        assert err.code == code
        assert err.http_status == vec["httpStatus"]
        assert err.retryable is vec["retryable"]
        assert err.details == {"vector": code}
        assert err.operation_id == "vector.test"
        assert err.suggestions == [f"Handle {code}"]

    # HTTP 426 version negotiation always maps to UpgradeRequiredError
    upgrade_err = error_from_api_payload(
        426,
        {
            "ok": False,
            "error": {
                "code": "SERVICE_PROTOCOL_INCOMPATIBLE",
                "message": "Unsupported protocol version 99.",
                "details": {"supportedProtocolVersion": SERVICE_PROTOCOL_VERSION},
                "retryable": False,
                "suggestions": ["Use protocol version 1."],
            },
        },
        fallback_operation_id="system.health",
    )
    assert isinstance(upgrade_err, UpgradeRequiredError)
    assert upgrade_err.http_status == 426
    assert upgrade_err.code == "SERVICE_PROTOCOL_INCOMPATIBLE"
    assert upgrade_err.operation_id == "system.health"
