"""Stdio JSONL probe and control protocol for the managed Spatial Worker."""

from __future__ import annotations

import importlib
import importlib.metadata
import os
import platform
from typing import Any

from .geometry import GeometryValidationError, SCHEMA_VERSION, run_geometry_probe

PROTOCOL_VERSION = 1
ENGINE_VERSION = "0.1.0"

NATIVE_LIBRARIES: tuple[tuple[str, str], ...] = (
    ("numpy", "numpy"),
    ("SimpleITK", "SimpleITK"),
    ("vtk", "vtk"),
    ("pydicom", "pydicom"),
    ("zstandard", "zstandard"),
)


def resolve_protocol_version() -> int:
    """Return active protocol version, allowing explicit test override via env var."""
    override = os.environ.get("MS_WORKER_PROTOCOL_OVERRIDE")
    if override is not None and override.strip() != "":
        try:
            return int(override.strip())
        except ValueError:
            return -1
    return PROTOCOL_VERSION


def collect_library_versions(*, verify_imports: bool = False) -> dict[str, str]:
    """Collect installed native library versions without eager VTK/SimpleITK import by default."""
    versions: dict[str, str] = {}
    for dist_name, module_name in NATIVE_LIBRARIES:
        if verify_imports:
            module = importlib.import_module(module_name)
            version = getattr(module, "__version__", None)
            if not isinstance(version, str) or not version:
                version = importlib.metadata.version(dist_name)
            versions[dist_name] = version
        else:
            try:
                versions[dist_name] = importlib.metadata.version(dist_name)
            except importlib.metadata.PackageNotFoundError:
                versions[dist_name] = "unavailable"
    return versions


def handle_message(payload: Any) -> tuple[dict[str, Any], bool]:
    """Process one decoded JSONL message and return (response, should_exit)."""
    if not isinstance(payload, dict):
        return (
            {
                "schemaVersion": 1,
                "id": None,
                "ok": False,
                "error": {
                    "code": "INVALID_ARGUMENT",
                    "message": "Worker request must be a JSON object.",
                    "retryable": False,
                },
            },
            False,
        )

    msg_id = payload.get("id")
    msg_type = payload.get("type")

    if "schemaVersion" in payload:
        version = payload["schemaVersion"]
        if isinstance(version, bool) or not isinstance(version, int):
            return (
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "ok": False,
                    "error": {
                        "code": "INVALID_ARGUMENT",
                        "message": "Worker message schemaVersion must be an integer.",
                        "retryable": False,
                    },
                },
                False,
            )
        if version != SCHEMA_VERSION:
            return (
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "ok": False,
                    "error": {
                        "code": "UNSUPPORTED_SCHEMA_VERSION",
                        "message": f"Unsupported schemaVersion {version}; worker supports schemaVersion {SCHEMA_VERSION}.",
                        "details": {
                            "receivedSchemaVersion": version,
                            "supportedSchemaVersion": SCHEMA_VERSION,
                        },
                        "retryable": False,
                        "suggestions": [
                            f"Migrate the request to schemaVersion {SCHEMA_VERSION} or upgrade the spatial worker."
                        ],
                    },
                },
                False,
            )

    if msg_type == "operation":
        operation = payload.get("operation")
        if operation == "geometry.probe":
            try:
                result = run_geometry_probe(payload.get("payload"))
            except GeometryValidationError as exc:
                return (
                    {
                        "schemaVersion": SCHEMA_VERSION,
                        "id": msg_id,
                        "ok": False,
                        "error": exc.to_error_dict(),
                    },
                    False,
                )
            except Exception:
                return (
                    {
                        "schemaVersion": SCHEMA_VERSION,
                        "id": msg_id,
                        "ok": False,
                        "error": {
                            "code": "WORKER_FAILED",
                            "message": "Spatial worker failed while executing geometry.probe.",
                            "retryable": False,
                        },
                    },
                    False,
                )

            return (
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "ok": True,
                    "operation": "geometry.probe",
                    "result": result,
                },
                False,
            )

        if operation == "dicom.decodePair":
            from .dicom_decode import DicomDecodeError, run_dicom_decode_pair_operation

            try:
                result = run_dicom_decode_pair_operation(payload.get("payload"))
            except DicomDecodeError as exc:
                return (
                    {
                        "schemaVersion": SCHEMA_VERSION,
                        "id": msg_id,
                        "ok": False,
                        "error": exc.to_error_dict(),
                    },
                    False,
                )
            except Exception:
                return (
                    {
                        "schemaVersion": SCHEMA_VERSION,
                        "id": msg_id,
                        "ok": False,
                        "error": {
                            "code": "WORKER_FAILED",
                            "message": "Spatial worker failed while executing dicom.decodePair.",
                            "retryable": False,
                        },
                    },
                    False,
                )

            return (
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "ok": True,
                    "operation": "dicom.decodePair",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.reconstructSurface":
            from .surface import (
                SurfaceReconstructionError,
                run_reconstruct_surface_operation,
            )

            try:
                result = run_reconstruct_surface_operation(payload.get("payload"))
            except SurfaceReconstructionError as exc:
                return (
                    {
                        "schemaVersion": SCHEMA_VERSION,
                        "id": msg_id,
                        "ok": False,
                        "error": exc.to_error_dict(),
                    },
                    False,
                )
            except Exception:
                return (
                    {
                        "schemaVersion": SCHEMA_VERSION,
                        "id": msg_id,
                        "ok": False,
                        "error": {
                            "code": "WORKER_FAILED",
                            "message": "Spatial worker failed while executing spatial.reconstructSurface.",
                            "retryable": False,
                        },
                    },
                    False,
                )

            return (
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "ok": True,
                    "operation": "spatial.reconstructSurface",
                    "result": result,
                },
                False,
            )

        return (
            {
                "schemaVersion": SCHEMA_VERSION,
                "id": msg_id,
                "ok": False,
                "error": {
                    "code": "UNSUPPORTED_OPERATION",
                    "message": f"Unsupported worker operation: {operation!r}",
                    "retryable": False,
                },
            },
            False,
        )

    if msg_type == "probe":
        verify_imports_raw = payload.get("verifyImports", False)
        if not isinstance(verify_imports_raw, bool):
            return (
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "ok": False,
                    "error": {
                        "code": "INVALID_ARGUMENT",
                        "message": "Worker probe verifyImports must be a boolean.",
                        "retryable": False,
                    },
                },
                False,
            )
        verify_imports = verify_imports_raw
        try:
            libraries = collect_library_versions(verify_imports=verify_imports)
        except Exception:
            return (
                {
                    "schemaVersion": 1,
                    "id": msg_id,
                    "ok": False,
                    "error": {
                        "code": "WORKER_FAILED",
                        "message": "Failed to verify required spatial libraries.",
                        "retryable": False,
                    },
                },
                False,
            )

        return (
            {
                "schemaVersion": 1,
                "id": msg_id,
                "ok": True,
                "protocolVersion": resolve_protocol_version(),
                "engineVersion": ENGINE_VERSION,
                "pythonVersion": platform.python_version(),
                "libraries": libraries,
            },
            False,
        )

    if msg_type == "shutdown":
        return (
            {
                "schemaVersion": 1,
                "id": msg_id,
                "ok": True,
                "status": "shutting_down",
            },
            True,
        )

    return (
        {
            "schemaVersion": 1,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "UNSUPPORTED_OPERATION",
                "message": f"Unsupported worker message type: {msg_type!r}",
                "retryable": False,
            },
        },
        False,
    )
