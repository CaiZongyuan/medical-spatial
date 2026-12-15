"""Stdio JSONL probe and control protocol for the managed Spatial Worker."""

from __future__ import annotations

import importlib
import importlib.metadata
import os
import platform
from typing import Any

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

    if msg_type == "probe":
        verify_imports = bool(payload.get("verifyImports", False))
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
