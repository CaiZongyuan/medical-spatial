"""Stdio JSONL probe and control protocol for the managed Spatial Worker."""

from __future__ import annotations

import hashlib
import importlib
import importlib.metadata
import os
import pathlib
import platform
import sys
import time
import zlib
from collections.abc import Callable
from typing import Any

from .geometry import GeometryValidationError, SCHEMA_VERSION, run_geometry_probe

PROTOCOL_VERSION = 1
ENGINE_VERSION = "0.1.0"
RESERVED_INTERACTIVE_CORES = 2

THREAD_LIMIT_ENV_VARS: tuple[str, ...] = (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS",
    "VTK_SMP_MAX_THREADS",
    "NUMEXPR_NUM_THREADS",
)

NATIVE_LIBRARIES: tuple[tuple[str, str], ...] = (
    ("numpy", "numpy"),
    ("SimpleITK", "SimpleITK"),
    ("vtk", "vtk"),
    ("pydicom", "pydicom"),
    ("zstandard", "zstandard"),
)


def compute_default_max_native_threads() -> int:
    """Reserve at least 2 logical cores for interactive foreground work."""
    total_cores = os.cpu_count() or 1
    return max(1, int(total_cores) - RESERVED_INTERACTIVE_CORES)


def ensure_default_thread_limits() -> int:
    """Ensure native library thread-pool env vars are bounded to preserve interactive headroom."""
    default_threads = compute_default_max_native_threads()
    for var_name in THREAD_LIMIT_ENV_VARS:
        current = os.environ.get(var_name)
        if current is None or not current.strip():
            os.environ[var_name] = str(default_threads)
    return default_threads


def get_thread_budget() -> dict[str, Any]:
    """Return active native thread-pool environment caps without leaking host paths."""
    env_snapshot: dict[str, str] = {}
    parsed_values: list[int] = []
    for var_name in THREAD_LIMIT_ENV_VARS:
        raw = os.environ.get(var_name)
        if raw is not None and raw.strip():
            val = raw.strip()
            env_snapshot[var_name] = val
            try:
                n = int(val)
                if n >= 1:
                    parsed_values.append(n)
            except ValueError:
                pass
    max_threads = min(parsed_values) if parsed_values else None
    return {
        "maxNativeThreads": max_threads,
        "env": env_snapshot,
    }


def get_loaded_heavy_modules() -> list[str]:
    """Inspect sys.modules to report which heavy native modules are loaded (without importing them)."""
    loaded: list[str] = []
    if "vtk" in sys.modules or "vtkmodules" in sys.modules:
        loaded.append("vtk")
    if "SimpleITK" in sys.modules:
        loaded.append("SimpleITK")
    return loaded


def resolve_worker_pool() -> str:
    raw = os.environ.get("MS_WORKER_POOL", "").strip().lower()
    if raw in ("interactive", "background", "default"):
        return raw
    return "default"


def _make_cancel_checker(raw_payload: Any) -> Callable[[], bool]:
    """Build a lightweight chunk-boundary cancellation checker using an optional sentinel file."""
    sentinel_paths: list[pathlib.Path] = []
    env_cancel = os.environ.get("MS_WORKER_CANCEL_FILE", "").strip()
    if env_cancel:
        sentinel_paths.append(pathlib.Path(env_cancel))
    if isinstance(raw_payload, dict):
        limits = raw_payload.get("limits")
        if isinstance(limits, dict):
            raw_sig = limits.get("cancelSignalPath")
            if isinstance(raw_sig, str) and raw_sig.strip():
                sentinel_paths.append(pathlib.Path(raw_sig.strip()))
        raw_out = raw_payload.get("outputDir")
        if isinstance(raw_out, str) and raw_out.strip():
            sentinel_paths.append(pathlib.Path(raw_out.strip()) / ".ms-cancel")

    if not sentinel_paths:
        return lambda: False

    def _is_cancelled() -> bool:
        for path in sentinel_paths:
            try:
                if path.exists():
                    return True
            except OSError:
                continue
        return False

    return _is_cancelled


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


def _resolve_probe_output_dir(
    raw_output_dir: Any,
    raw_allowed_root: Any,
) -> pathlib.Path:
    """Resolve probe.compute outputDir while strictly enforcing MS_WORKER_ALLOWED_ROOT and allowedRoot."""
    if not isinstance(raw_output_dir, str) or not raw_output_dir.strip():
        raise ValueError("outputDir must be a non-empty string.")
    if raw_allowed_root is not None and (
        not isinstance(raw_allowed_root, str) or not raw_allowed_root.strip()
    ):
        raise ValueError("allowedRoot must be a non-empty string when provided.")

    try:
        resolved = pathlib.Path(raw_output_dir).resolve()
    except OSError as exc:
        raise ValueError(f"Unable to resolve outputDir ({type(exc).__name__}).") from exc

    boundary_roots: list[tuple[str, str]] = []
    env_root = os.environ.get("MS_WORKER_ALLOWED_ROOT")
    if env_root and env_root.strip():
        boundary_roots.append(("MS_WORKER_ALLOWED_ROOT", env_root.strip()))
    if isinstance(raw_allowed_root, str) and raw_allowed_root.strip():
        boundary_roots.append(("allowedRoot", raw_allowed_root.strip()))

    for root_label, raw_root in boundary_roots:
        try:
            resolved_root = pathlib.Path(raw_root).resolve()
        except OSError as exc:
            raise ValueError(
                f"Unable to resolve {root_label} directory ({type(exc).__name__})."
            ) from exc
        if not resolved.is_relative_to(resolved_root):
            raise PermissionError(
                f"outputDir falls outside the authorized {root_label} boundary."
            )

    return resolved


def _synthesize_probe_bytes(seed: str, byte_count: int) -> bytes:
    chunks: list[bytes] = []
    remaining = byte_count
    block_index = 0
    while remaining > 0:
        digest = hashlib.sha256(f"{seed}:{block_index}".encode("utf-8")).digest()
        take = min(len(digest), remaining)
        chunks.append(digest[:take])
        remaining -= take
        block_index += 1
    return b"".join(chunks)


def _run_probe_compute(
    msg_id: Any,
    raw_payload: Any,
    *,
    emit_progress: Callable[[dict[str, Any]], None] | None,
    emit_stderr: Callable[[str], None] | None,
) -> dict[str, Any]:
    if not isinstance(raw_payload, dict):
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "INVALID_ARGUMENT",
                "message": "probe.compute payload must be a JSON object.",
                "retryable": False,
            },
        }

    if "schemaVersion" in raw_payload:
        ver = raw_payload["schemaVersion"]
        if isinstance(ver, bool) or not isinstance(ver, int):
            return {
                "schemaVersion": SCHEMA_VERSION,
                "id": msg_id,
                "ok": False,
                "error": {
                    "code": "INVALID_ARGUMENT",
                    "message": "probe.compute schemaVersion must be an integer.",
                    "retryable": False,
                },
            }
        if ver != SCHEMA_VERSION:
            return {
                "schemaVersion": SCHEMA_VERSION,
                "id": msg_id,
                "ok": False,
                "error": {
                    "code": "UNSUPPORTED_SCHEMA_VERSION",
                    "message": f"Unsupported schemaVersion {ver}; worker supports schemaVersion {SCHEMA_VERSION}.",
                    "details": {
                        "receivedSchemaVersion": ver,
                        "supportedSchemaVersion": SCHEMA_VERSION,
                    },
                    "retryable": False,
                },
            }

    seed = raw_payload.get("seed")
    if not isinstance(seed, str) or not seed.strip() or len(seed) > 128:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "INVALID_ARGUMENT",
                "message": "seed must be a non-empty string up to 128 characters.",
                "retryable": False,
            },
        }

    byte_count = raw_payload.get("byteCount", 1024)
    if isinstance(byte_count, bool) or not isinstance(byte_count, int) or byte_count < 16 or byte_count > 65536:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "INVALID_ARGUMENT",
                "message": "byteCount must be an integer between 16 and 65536.",
                "retryable": False,
            },
        }

    delay_ms = raw_payload.get("delayMs", 0)
    if isinstance(delay_ms, bool) or not isinstance(delay_ms, int) or delay_ms < 0 or delay_ms > 2000:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "INVALID_ARGUMENT",
                "message": "delayMs must be an integer between 0 and 2000.",
                "retryable": False,
            },
        }

    simulate_failure = raw_payload.get("simulateFailure", False)
    if not isinstance(simulate_failure, bool):
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "INVALID_ARGUMENT",
                "message": "simulateFailure must be a boolean.",
                "retryable": False,
            },
        }

    try:
        output_dir = _resolve_probe_output_dir(
            raw_payload.get("outputDir"),
            raw_payload.get("allowedRoot"),
        )
    except PermissionError as exc:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "PERMISSION_DENIED",
                "message": str(exc),
                "details": {"field": "outputDir"},
                "retryable": False,
                "suggestions": [
                    "Provide an outputDir strictly inside the Core-configured allowed root."
                ],
            },
        }
    except ValueError as exc:
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "INVALID_ARGUMENT",
                "message": str(exc),
                "details": {"field": "outputDir"},
                "retryable": False,
            },
        }

    def _log(line: str) -> None:
        if emit_stderr is not None:
            emit_stderr(line)

    def _progress(pct: int, phase: str, message: str) -> None:
        if emit_progress is not None:
            emit_progress(
                {
                    "schemaVersion": SCHEMA_VERSION,
                    "id": msg_id,
                    "type": "progress",
                    "progress": pct,
                    "phase": phase,
                    "message": message,
                }
            )

    _log(f"[spatial-worker] probe.compute start id={msg_id} byteCount={byte_count} delayMs={delay_ms}")
    _progress(0, "initializing", "Preparing deterministic compute probe.")

    if delay_ms > 0:
        time.sleep((delay_ms / 2.0) / 1000.0)

    _log(f"[spatial-worker] probe.compute step=50 id={msg_id}")
    _progress(50, "computing", "Synthesizing deterministic binary payload.")

    if simulate_failure:
        _log(f"[spatial-worker] probe.compute simulated failure id={msg_id}")
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "WORKER_FAILED",
                "message": "Simulated worker failure in probe.compute; no staged output written.",
                "details": {
                    "operation": "probe.compute",
                    "simulated": True,
                },
                "retryable": False,
                "suggestions": [
                    "Retry with simulateFailure=false to complete the probe compute job."
                ],
            },
        }

    payload_bytes = _synthesize_probe_bytes(seed, byte_count)
    sha256_hex = hashlib.sha256(payload_bytes).hexdigest()
    checksum_hex = f"{zlib.crc32(payload_bytes) & 0xFFFFFFFF:08x}"
    staged_file_name = f"probe-{sha256_hex[:12]}.bin"

    output_dir.mkdir(parents=True, exist_ok=True)
    target_path = output_dir / staged_file_name
    tmp_path = output_dir / f".{staged_file_name}.{os.getpid()}.tmp"
    try:
        with open(tmp_path, "wb") as handle:
            handle.write(payload_bytes)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target_path)
    except OSError:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        _log(f"[spatial-worker] probe.compute staging write failed id={msg_id}")
        return {
            "schemaVersion": SCHEMA_VERSION,
            "id": msg_id,
            "ok": False,
            "error": {
                "code": "WORKER_FAILED",
                "message": "Failed to write staged probe binary payload.",
                "retryable": True,
            },
        }

    if delay_ms > 0:
        time.sleep((delay_ms / 2.0) / 1000.0)

    _progress(100, "staged", "Deterministic binary payload staged.")
    _log(f"[spatial-worker] probe.compute completed id={msg_id} sha256={sha256_hex[:12]}")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "id": msg_id,
        "ok": True,
        "operation": "probe.compute",
        "data": {
            "stagedFileName": staged_file_name,
            "byteLength": len(payload_bytes),
            "sha256": sha256_hex,
            "checksumHex": checksum_hex,
            "stepsCompleted": 3,
        },
    }


def handle_message(
    payload: Any,
    *,
    emit_progress: Callable[[dict[str, Any]], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> tuple[dict[str, Any], bool]:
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
        if operation == "probe.compute":
            return (
                _run_probe_compute(
                    msg_id,
                    payload.get("payload"),
                    emit_progress=emit_progress,
                    emit_stderr=emit_stderr,
                ),
                False,
            )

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

        if operation == "dicom.decodeCtSeries":
            from .dicom_decode import DicomDecodeError, run_dicom_decode_ct_operation

            def _emit_ct_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_dicom_decode_ct_operation(
                    payload.get("payload"),
                    emit_progress=_emit_ct_progress,
                    emit_stderr=emit_stderr,
                )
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
                            "message": "Spatial worker failed while executing dicom.decodeCtSeries.",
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
                    "operation": "dicom.decodeCtSeries",
                    "result": result,
                },
                False,
            )

        if operation == "segmentation.import":
            from .dicom_decode import DicomDecodeError
            from .seg_import import run_seg_import_operation

            def _emit_seg_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_seg_import_operation(
                    payload.get("payload"),
                    emit_progress=_emit_seg_progress,
                    emit_stderr=emit_stderr,
                )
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
                            "message": "Spatial worker failed while executing segmentation.import.",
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
                    "operation": "segmentation.import",
                    "result": result,
                },
                False,
            )

        if operation == "segmentation.readMask":
            from .dicom_decode import DicomDecodeError
            from .seg_import import run_seg_read_mask_operation

            try:
                result = run_seg_read_mask_operation(
                    payload.get("payload"),
                    emit_stderr=emit_stderr,
                )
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
                            "message": "Spatial worker failed while executing segmentation.readMask.",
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
                    "operation": "segmentation.readMask",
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

        if operation in ("nifti.inspectHeader", "nifti.decodeVolume", "nifti.decodeMaskSet"):
            from .nifti_io import (
                NiftiIoError,
                run_nifti_decode_mask_set_operation,
                run_nifti_decode_volume_operation,
                run_nifti_inspect_header_operation,
            )

            def _emit_nifti_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                if operation == "nifti.inspectHeader":
                    result = run_nifti_inspect_header_operation(payload.get("payload"))
                elif operation == "nifti.decodeVolume":
                    result = run_nifti_decode_volume_operation(
                        payload.get("payload"),
                        emit_progress=_emit_nifti_progress,
                        emit_stderr=emit_stderr,
                    )
                else:
                    result = run_nifti_decode_mask_set_operation(
                        payload.get("payload"),
                        emit_progress=_emit_nifti_progress,
                        emit_stderr=emit_stderr,
                    )
            except NiftiIoError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
                    "result": result,
                },
                False,
            )

        if operation == "annotation.applyStroke":
            from .annotation import (
                AnnotationError,
                run_annotation_apply_stroke_operation,
            )

            try:
                result = run_annotation_apply_stroke_operation(
                    payload.get("payload"),
                    emit_stderr=emit_stderr,
                )
            except AnnotationError as exc:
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
                            "message": "Spatial worker failed while executing annotation.applyStroke.",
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
                    "operation": "annotation.applyStroke",
                    "result": result,
                },
                False,
            )

        if operation in (
            "history.applyPatch",
            "history.diff",
            "history.compactCheckpoint",
        ):
            from .annotation import AnnotationError
            from .history_checkpoint import (
                run_history_apply_patch_operation,
                run_history_compact_checkpoint_operation,
                run_history_diff_operation,
            )

            def _emit_history_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                if operation == "history.applyPatch":
                    result = run_history_apply_patch_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                elif operation == "history.diff":
                    result = run_history_diff_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                else:
                    result = run_history_compact_checkpoint_operation(
                        payload.get("payload"),
                        emit_progress=_emit_history_progress,
                        emit_stderr=emit_stderr,
                    )
            except AnnotationError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
                    "result": result,
                },
                False,
            )

        if operation in ("annotation.applyContour", "segmentation.applyPatch"):
            from .annotation import AnnotationError
            from .segment_ops import (
                run_annotation_apply_contour_operation,
                run_segmentation_apply_patch_operation,
            )

            try:
                if operation == "annotation.applyContour":
                    result = run_annotation_apply_contour_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                else:
                    result = run_segmentation_apply_patch_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
            except AnnotationError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
                    "result": result,
                },
                False,
            )

        if operation in (
            "image.overview",
            "image.montage",
            "image.slice",
            "image.crop",
            "image.sample",
            "segmentation.overlay",
        ):
            from .observation import (
                ObservationError,
                run_image_crop_operation,
                run_image_montage_operation,
                run_image_overview_operation,
                run_image_sample_operation,
                run_image_slice_operation,
                run_segmentation_overlay_operation,
            )

            try:
                if operation == "image.overview":
                    result = run_image_overview_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                elif operation == "image.montage":
                    result = run_image_montage_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                elif operation == "image.slice":
                    result = run_image_slice_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                elif operation == "image.crop":
                    result = run_image_crop_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                elif operation == "image.sample":
                    result = run_image_sample_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
                else:
                    result = run_segmentation_overlay_operation(
                        payload.get("payload"),
                        emit_stderr=emit_stderr,
                    )
            except ObservationError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
                    "result": result,
                },
                False,
            )

        if operation == "spatial.volume":
            from .spatial_compute import (
                SpatialComputeError,
                run_spatial_volume_operation,
            )

            def _emit_volume_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_spatial_volume_operation(
                    payload.get("payload"),
                    emit_progress=_emit_volume_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except SpatialComputeError as exc:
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
                            "message": "Spatial worker failed while executing spatial.volume.",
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
                    "operation": "spatial.volume",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.reconstruct":
            from .surface import SurfaceReconstructionError
            from .surface_reconstruct import run_spatial_reconstruct_operation

            def _emit_reconstruct_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_spatial_reconstruct_operation(
                    payload.get("payload"),
                    emit_progress=_emit_reconstruct_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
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
                            "message": "Spatial worker failed while executing spatial.reconstruct.",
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
                    "operation": "spatial.reconstruct",
                    "result": result,
                },
                False,
            )

        if operation in ("segmentation.boolean", "segmentation.components"):
            from .spatial_boolean import (
                SpatialBooleanError,
                run_segmentation_boolean_operation,
                run_segmentation_components_operation,
            )

            def _emit_boolean_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                if operation == "segmentation.boolean":
                    result = run_segmentation_boolean_operation(
                        payload.get("payload"),
                        emit_progress=_emit_boolean_progress,
                        emit_stderr=emit_stderr,
                        is_cancelled=_make_cancel_checker(payload.get("payload")),
                    )
                else:
                    result = run_segmentation_components_operation(
                        payload.get("payload"),
                        emit_progress=_emit_boolean_progress,
                        emit_stderr=emit_stderr,
                        is_cancelled=_make_cancel_checker(payload.get("payload")),
                    )
            except SpatialBooleanError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
                    "result": result,
                },
                False,
            )

        if operation == "spatial.transformPoint":
            from .spatial_transform import (
                SpatialTransformError,
                run_spatial_transform_point_operation,
            )

            try:
                result = run_spatial_transform_point_operation(
                    payload.get("payload"),
                    emit_stderr=emit_stderr,
                )
            except SpatialTransformError as exc:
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
                            "message": "Spatial worker failed while executing spatial.transformPoint.",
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
                    "operation": "spatial.transformPoint",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.resample":
            from .spatial_transform import (
                SpatialTransformError,
                run_spatial_resample_operation,
            )

            def _emit_resample_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_spatial_resample_operation(
                    payload.get("payload"),
                    emit_progress=_emit_resample_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except SpatialTransformError as exc:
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
                            "message": "Spatial worker failed while executing spatial.resample.",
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
                    "operation": "spatial.resample",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.splitByPlane":
            from .spatial_split import (
                SpatialSplitError,
                run_spatial_split_by_plane_operation,
            )

            def _emit_split_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_spatial_split_by_plane_operation(
                    payload.get("payload"),
                    emit_progress=_emit_split_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except SpatialSplitError as exc:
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
                            "message": "Spatial worker failed while executing spatial.splitByPlane.",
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
                    "operation": "spatial.splitByPlane",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.distancePoint":
            from .spatial_distance import (
                SpatialDistanceError,
                run_spatial_distance_point_operation,
            )

            try:
                result = run_spatial_distance_point_operation(
                    payload.get("payload"),
                    emit_stderr=emit_stderr,
                )
            except SpatialDistanceError as exc:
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
                            "message": "Spatial worker failed while executing spatial.distancePoint.",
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
                    "operation": "spatial.distancePoint",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.distanceSurface":
            from .spatial_distance import (
                SpatialDistanceError,
                run_spatial_distance_surface_operation,
            )

            def _emit_distance_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_spatial_distance_surface_operation(
                    payload.get("payload"),
                    emit_progress=_emit_distance_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except SpatialDistanceError as exc:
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
                            "message": "Spatial worker failed while executing spatial.distanceSurface.",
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
                    "operation": "spatial.distanceSurface",
                    "result": result,
                },
                False,
            )

        if operation == "algorithm.readRoi":
            from .algorithm_gateway import (
                AlgorithmGatewayError,
                run_algorithm_read_roi_operation,
            )

            try:
                result = run_algorithm_read_roi_operation(
                    payload.get("payload"),
                    emit_stderr=emit_stderr,
                )
            except AlgorithmGatewayError as exc:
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
                            "message": "Spatial worker failed while executing algorithm.readRoi.",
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
                    "operation": "algorithm.readRoi",
                    "result": result,
                },
                False,
            )

        if operation == "algorithm.applyMask":
            from .algorithm_gateway import (
                AlgorithmGatewayError,
                run_algorithm_apply_mask_operation,
            )

            def _emit_alg_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_algorithm_apply_mask_operation(
                    payload.get("payload"),
                    emit_progress=_emit_alg_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except AlgorithmGatewayError as exc:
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
                            "message": "Spatial worker failed while executing algorithm.applyMask.",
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
                    "operation": "algorithm.applyMask",
                    "result": result,
                },
                False,
            )

        if operation == "algorithm.applyMaskSet":
            from .algorithm_gateway import (
                AlgorithmGatewayError,
                run_algorithm_apply_mask_set_operation,
            )

            def _emit_alg_set_progress(pct: int, phase: str, message: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": pct,
                            "phase": phase,
                            "message": message,
                        }
                    )

            try:
                result = run_algorithm_apply_mask_set_operation(
                    payload.get("payload"),
                    emit_progress=_emit_alg_set_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except AlgorithmGatewayError as exc:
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
                            "message": "Spatial worker failed while executing algorithm.applyMaskSet.",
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
                    "operation": "algorithm.applyMaskSet",
                    "result": result,
                },
                False,
            )

        if operation == "export.volumeNifti":
            from .nifti_io import NiftiIoError, export_nifti_volume

            def _emit_vol_export_progress(pct: int, phase: str, msg: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": max(0, min(100, int(pct))),
                            "phase": phase,
                            "message": msg,
                        }
                    )

            try:
                result = export_nifti_volume(
                    payload.get("payload"),
                    emit_progress=_emit_vol_export_progress,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except NiftiIoError as exc:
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
                            "message": "Spatial worker failed while executing export.volumeNifti.",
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
                    "operation": "export.volumeNifti",
                    "result": result,
                },
                False,
            )

        if operation == "spatial.importFlirtRegistration":
            from .flirt_registration import (
                FlirtRegistrationError,
                run_spatial_import_flirt_operation,
            )

            try:
                result = run_spatial_import_flirt_operation(payload.get("payload"))
            except FlirtRegistrationError as exc:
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
                            "message": "Spatial worker failed while executing spatial.importFlirtRegistration.",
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
                    "operation": "spatial.importFlirtRegistration",
                    "result": result,
                },
                False,
            )

        if operation in ("export.nifti", "export.seg", "export.mesh"):
            from .export_io import (
                ExportIoError,
                export_dicom_seg,
                export_formal_mesh,
                export_nifti_segmentation,
            )

            def _emit_export_progress(pct: int, phase: str, msg: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": max(0, min(100, int(pct))),
                            "phase": phase,
                            "message": msg,
                        }
                    )

            handlers = {
                "export.nifti": export_nifti_segmentation,
                "export.seg": export_dicom_seg,
                "export.mesh": export_formal_mesh,
            }
            try:
                result = handlers[operation](
                    payload.get("payload"),
                    emit_progress=_emit_export_progress,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except ExportIoError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
                    "result": result,
                },
                False,
            )

        if operation in (
            "segmentation.morphology",
            "segmentation.filterIslands",
            "segmentation.interpolate",
            "segmentation.regionGrow",
            "spatial.register",
            "vascular.territory",
        ):
            from .p1_operators import (
                P1OperatorError,
                run_segmentation_filter_islands_operation,
                run_segmentation_interpolate_operation,
                run_segmentation_morphology_operation,
                run_segmentation_region_grow_operation,
                run_spatial_register_operation,
                run_vascular_territory_operation,
            )

            def _emit_p1_progress(pct: int, phase: str, msg: str) -> None:
                if emit_progress is not None:
                    emit_progress(
                        {
                            "schemaVersion": SCHEMA_VERSION,
                            "id": msg_id,
                            "type": "progress",
                            "progress": max(0, min(100, int(pct))),
                            "phase": phase,
                            "message": msg,
                        }
                    )

            p1_handlers = {
                "segmentation.morphology": run_segmentation_morphology_operation,
                "segmentation.filterIslands": run_segmentation_filter_islands_operation,
                "segmentation.interpolate": run_segmentation_interpolate_operation,
                "segmentation.regionGrow": run_segmentation_region_grow_operation,
                "spatial.register": run_spatial_register_operation,
                "vascular.territory": run_vascular_territory_operation,
            }
            try:
                result = p1_handlers[operation](
                    payload.get("payload"),
                    emit_progress=_emit_p1_progress,
                    emit_stderr=emit_stderr,
                    is_cancelled=_make_cancel_checker(payload.get("payload")),
                )
            except P1OperatorError as exc:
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
                            "message": f"Spatial worker failed while executing {operation}.",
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
                    "operation": operation,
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
                "loadedHeavyModules": get_loaded_heavy_modules(),
                "threadBudget": get_thread_budget(),
                "workerPool": resolve_worker_pool(),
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
