from __future__ import annotations

import re
from typing import Any

_WINDOWS_PATH_RE = re.compile(r"(?:^|[\s'\"(])[A-Za-z]:[\\/]")
_POSIX_HOME_RE = re.compile(r"(?:^|[\s'\"(])/(?:Users|home|var/folders|tmp|private|etc|opt|mnt)/")
_UNC_PATH_RE = re.compile(r"\\\\[A-Za-z0-9_.-]+\\")


def contains_local_filesystem_path(text: str) -> bool:
    """Detect common Windows, POSIX home/system, or UNC local filesystem paths."""
    return bool(
        _WINDOWS_PATH_RE.search(text)
        or _POSIX_HOME_RE.search(text)
        or _UNC_PATH_RE.search(text)
    )


def sanitize_public_message(message: str, fallback: str) -> str:
    """Ensure client-generated error messages never leak local filesystem paths."""
    cleaned = message.strip()
    if not cleaned or contains_local_filesystem_path(cleaned):
        return fallback
    return cleaned


class MedicalSpatialError(Exception):
    """Base structured exception for all Medical Spatial Core client and API errors."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "INTERNAL_ERROR",
        http_status: int | None = None,
        retryable: bool = False,
        details: dict[str, Any] | None = None,
        suggestions: list[str] | None = None,
        operation_id: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status
        self.retryable = bool(retryable)
        self.details = dict(details) if details is not None else None
        self.suggestions = list(suggestions) if suggestions is not None else []
        self.operation_id = operation_id

    def to_dict(self) -> dict[str, Any]:
        """Serialize to the canonical public ApiErrorResponse shape."""
        error_obj: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.details is not None:
            error_obj["details"] = self.details
        if self.suggestions:
            error_obj["suggestions"] = self.suggestions

        payload: dict[str, Any] = {
            "ok": False,
            "error": error_obj,
        }
        if self.operation_id is not None:
            payload["operationId"] = self.operation_id
        if self.http_status is not None:
            payload["httpStatus"] = self.http_status
        return payload

    def __str__(self) -> str:
        parts = [f"[{self.code}]"]
        if self.http_status is not None:
            parts.append(f"(HTTP {self.http_status})")
        if self.operation_id:
            parts.append(f"<{self.operation_id}>")
        parts.append(self.message)
        return " ".join(parts)


class AuthenticationError(MedicalSpatialError):
    """Raised on HTTP 401 UNAUTHORIZED (missing, invalid, expired, or revoked credential)."""


class PermissionDeniedError(MedicalSpatialError):
    """Raised on HTTP 403 PERMISSION_DENIED (unauthorized workspace, project, or action)."""


class NotFoundError(MedicalSpatialError):
    """Raised on HTTP 404 RESOURCE_NOT_FOUND."""


class ConflictError(MedicalSpatialError):
    """Raised on HTTP 409 conflicts (idempotency, revision, stale observation, lock)."""


class UpgradeRequiredError(MedicalSpatialError):
    """Raised on HTTP 426 or discovery version negotiation mismatch."""


class ValidationError(MedicalSpatialError):
    """Raised on HTTP 400 / 416 / 422 argument, spatial, format, schema, or budget errors."""


class OptionalDependencyError(ValidationError):
    """Raised when an optional extra (such as `medical-spatial[numpy]`) is required but not installed."""


class JobCancelledError(MedicalSpatialError):
    """Raised when a Core job terminates in the CANCELLED state."""


class WorkerError(MedicalSpatialError):
    """Raised on HTTP 502 / 503 spatial worker or UI session errors."""


class ServiceUnreachableError(MedicalSpatialError):
    """Raised when the local Medical Spatial Core service cannot be reached."""


class NetworkTimeoutError(ServiceUnreachableError):
    """Raised when an HTTP request or job wait exceeds its configured timeout."""


_CONFLICT_CODES = frozenset(
    {
        "REVISION_CONFLICT",
        "IDEMPOTENCY_CONFLICT",
        "STALE_OBSERVATION",
        "SERVICE_LOCK_CONFLICT",
    }
)

_VALIDATION_CODES = frozenset(
    {
        "INVALID_ARGUMENT",
        "SPATIAL_MISMATCH",
        "UNSUPPORTED_FORMAT",
        "CORRUPT_ASSET",
        "UNSUPPORTED_SCHEMA_VERSION",
        "UNSUPPORTED_OPERATION",
        "LIMIT_EXCEEDED",
    }
)

_WORKER_CODES = frozenset(
    {
        "WORKER_FAILED",
        "WORKER_UNAVAILABLE",
        "WORKER_PROTOCOL_MISMATCH",
        "UI_SESSION_UNAVAILABLE",
    }
)


def build_error(
    *,
    code: str,
    message: str,
    http_status: int | None = None,
    retryable: bool = False,
    details: dict[str, Any] | None = None,
    suggestions: list[str] | None = None,
    operation_id: str | None = None,
) -> MedicalSpatialError:
    """Instantiate the most specific MedicalSpatialError subclass for an error code/status."""
    cls: type[MedicalSpatialError] = MedicalSpatialError

    if code == "CANCELLED":
        cls = JobCancelledError
    elif code == "OPTIONAL_DEPENDENCY_MISSING":
        cls = OptionalDependencyError
    elif http_status == 426 or code == "SERVICE_PROTOCOL_INCOMPATIBLE":
        cls = UpgradeRequiredError
    elif http_status == 401 or code == "UNAUTHORIZED":
        cls = AuthenticationError
    elif http_status == 403 or code == "PERMISSION_DENIED":
        cls = PermissionDeniedError
    elif http_status == 404 or code == "RESOURCE_NOT_FOUND":
        cls = NotFoundError
    elif http_status == 409 or code in _CONFLICT_CODES:
        cls = ConflictError
    elif code == "NETWORK_TIMEOUT":
        cls = NetworkTimeoutError
    elif code == "SERVICE_UNREACHABLE":
        cls = ServiceUnreachableError
    elif code in _WORKER_CODES or http_status in {502, 503}:
        cls = WorkerError
    elif http_status in {400, 416, 422} or code in _VALIDATION_CODES:
        cls = ValidationError

    return cls(
        message,
        code=code,
        http_status=http_status,
        retryable=retryable,
        details=details,
        suggestions=suggestions,
        operation_id=operation_id,
    )


def error_from_api_payload(
    status_code: int,
    payload: Any,
    *,
    fallback_operation_id: str | None = None,
) -> MedicalSpatialError:
    """Parse a Core HTTP ApiErrorResponse JSON payload into a typed MedicalSpatialError."""
    if isinstance(payload, dict) and payload.get("ok") is False and isinstance(payload.get("error"), dict):
        err = payload["error"]
        code = str(err.get("code") or "INTERNAL_ERROR")
        message = str(err.get("message") or f"HTTP {status_code} error from Medical Spatial service.")
        retryable = bool(err.get("retryable", status_code >= 500))
        details = err.get("details") if isinstance(err.get("details"), dict) else None
        raw_suggestions = err.get("suggestions")
        suggestions = (
            [str(item) for item in raw_suggestions if isinstance(item, str) and item]
            if isinstance(raw_suggestions, list)
            else []
        )
        op_id = payload.get("operationId")
        operation_id = str(op_id) if isinstance(op_id, str) and op_id else fallback_operation_id
        return build_error(
            code=code,
            message=message,
            http_status=status_code,
            retryable=retryable,
            details=details,
            suggestions=suggestions,
            operation_id=operation_id,
        )

    return build_error(
        code="INTERNAL_ERROR",
        message=f"Unexpected HTTP {status_code} response from Medical Spatial service.",
        http_status=status_code,
        retryable=status_code >= 500,
        operation_id=fallback_operation_id,
    )
