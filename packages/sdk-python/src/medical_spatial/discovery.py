from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from .contracts import (
    LOOPBACK_HOSTS,
    SCHEMA_VERSION,
    SERVICE_PROTOCOL_VERSION,
    ServiceDiscovery,
    check_schema_version,
    format_loopback_base_url,
)
from .exceptions import (
    NetworkTimeoutError,
    ServiceUnreachableError,
    UpgradeRequiredError,
    ValidationError,
    error_from_api_payload,
)

_FORBIDDEN_SECRET_SUBSTRINGS = (
    "token",
    "secret",
    "password",
    "passwd",
    "apikey",
    "api_key",
    "authorization",
    "credential",
    "cookie",
    "session",
)


def _is_loopback_url(url: str) -> bool:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    return host in LOOPBACK_HOSTS


def _read_discovery_json(workspace_dir: str | os.PathLike[str]) -> dict[str, Any]:
    root = Path(workspace_dir).expanduser().resolve()
    candidates = [
        root / ".service" / "discovery.json",
        root / ".medical-spatial" / "discovery.json",
    ]
    discovery_path = next((p for p in candidates if p.is_file()), None)
    if discovery_path is None:
        raise ServiceUnreachableError(
            "No live Core service discovery record (.service/discovery.json) was found in the target workspace.",
            code="SERVICE_UNREACHABLE",
            retryable=True,
            details={"reason": "DISCOVERY_FILE_MISSING"},
            suggestions=[
                "Start Medical Spatial Core for this workspace (e.g. `medical serve --workspace <dir>`) or pass an explicit base_url.",
            ],
        )

    try:
        raw = json.loads(discovery_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValidationError(
            "Workspace service discovery record is unreadable or malformed JSON.",
            code="INVALID_ARGUMENT",
            details={"reason": "DISCOVERY_MALFORMED"},
        ) from exc

    if not isinstance(raw, dict):
        raise ValidationError(
            "Workspace service discovery record must be a JSON object.",
            code="INVALID_ARGUMENT",
            details={"reason": "DISCOVERY_MALFORMED"},
        )
    return raw


def _assert_no_secret_fields(record: Any, *, _path: str = "") -> None:
    if isinstance(record, dict):
        for key, value in record.items():
            key_str = str(key)
            full_path = f"{_path}.{key_str}" if _path else key_str
            low = key_str.lower()
            if any(sub in low for sub in _FORBIDDEN_SECRET_SUBSTRINGS):
                raise ValidationError(
                    f'Discovery record must not contain secret or token field "{full_path}".',
                    code="INVALID_ARGUMENT",
                    details={"field": full_path},
                )
            _assert_no_secret_fields(value, _path=full_path)
    elif isinstance(record, list):
        for idx, item in enumerate(record):
            _assert_no_secret_fields(item, _path=f"{_path}[{idx}]")


def _probe_health(
    base_url: str,
    *,
    expected_protocol_version: int,
    timeout_s: float,
    transport: httpx.BaseTransport | None = None,
) -> dict[str, Any]:
    headers = {
        "Accept": "application/json",
        "X-MS-Protocol-Version": str(expected_protocol_version),
        "X-MS-Schema-Version": str(SCHEMA_VERSION),
    }
    trust_env = not _is_loopback_url(base_url)
    try:
        with httpx.Client(
            base_url=base_url.rstrip("/"),
            timeout=httpx.Timeout(timeout_s),
            transport=transport,
            trust_env=trust_env,
        ) as http:
            response = http.get("/v1/health", headers=headers)
    except httpx.TimeoutException as exc:
        raise NetworkTimeoutError(
            f"Timed out probing Core service health after {timeout_s}s.",
            code="NETWORK_TIMEOUT",
            retryable=True,
            details={"timeoutSeconds": timeout_s, "operation": "system.health"},
            suggestions=[
                "Verify the local Medical Spatial Core process is healthy and retry with a larger timeout_s.",
            ],
            operation_id="system.health",
        ) from exc
    except httpx.HTTPError as exc:
        raise ServiceUnreachableError(
            "Unable to connect to Medical Spatial Core service health endpoint.",
            code="SERVICE_UNREACHABLE",
            retryable=True,
            details={"reason": type(exc).__name__},
            suggestions=[
                "Confirm the Core service is running on the expected loopback port.",
            ],
            operation_id="system.health",
        ) from exc

    if response.status_code >= 400:
        try:
            err_payload = response.json()
        except ValueError:
            err_payload = None
        raise error_from_api_payload(
            response.status_code,
            err_payload,
            fallback_operation_id="system.health",
        )

    try:
        payload = response.json()
    except ValueError as exc:
        raise ValidationError(
            "Core service health endpoint returned non-JSON payload.",
            code="INTERNAL_ERROR",
            http_status=response.status_code,
            operation_id="system.health",
        ) from exc

    if not isinstance(payload, dict) or payload.get("ok") is not True or not isinstance(payload.get("data"), dict):
        raise ValidationError(
            "Core service health endpoint returned an unexpected payload shape.",
            code="INTERNAL_ERROR",
            http_status=response.status_code,
            operation_id="system.health",
        )

    health_data = payload["data"]
    check_schema_version(health_data, supported_version=SCHEMA_VERSION)

    service_info = health_data.get("service")
    if isinstance(service_info, dict):
        live_protocol = service_info.get("protocolVersion")
        if live_protocol is not None and live_protocol != expected_protocol_version:
            raise UpgradeRequiredError(
                f"Running Core service reported incompatible protocolVersion {live_protocol} (expected {expected_protocol_version}).",
                code="SERVICE_PROTOCOL_INCOMPATIBLE",
                http_status=426,
                retryable=False,
                details={
                    "existingProtocolVersion": live_protocol,
                    "expectedProtocolVersion": expected_protocol_version,
                },
                suggestions=[
                    f"Align client and Core service to protocolVersion {expected_protocol_version}.",
                ],
                operation_id="system.health",
            )

    return payload


def discover_service(
    workspace_dir: str | os.PathLike[str] | None = None,
    *,
    base_url: str | None = None,
    expected_protocol_version: int = SERVICE_PROTOCOL_VERSION,
    timeout_s: float = 5.0,
    verify_health: bool = True,
    transport: httpx.BaseTransport | None = None,
) -> ServiceDiscovery:
    """
    Discover and validate a local Medical Spatial Core service.

    Resolution order:
    1. Explicit `base_url` argument.
    2. Local workspace discovery record at `<workspace_dir>/.service/discovery.json`
       (or `<workspace_dir>/.medical-spatial/discovery.json`).
    3. Environment variable `MS_SERVICE_URL` (fallback).
    """
    if base_url is not None and base_url.strip():
        normalized = base_url.strip().rstrip("/")
        parsed = urlparse(normalized)
        host = parsed.hostname or ""
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if not host:
            raise ValidationError(
                "Invalid base_url: missing host.",
                code="INVALID_ARGUMENT",
                details={"field": "base_url"},
            )
        health_payload = (
            _probe_health(
                normalized,
                expected_protocol_version=expected_protocol_version,
                timeout_s=timeout_s,
                transport=transport,
            )
            if verify_health
            else None
        )
        service_info = (
            health_payload["data"].get("service", {})
            if isinstance(health_payload, dict) and isinstance(health_payload.get("data"), dict)
            else {}
        )
        workspaces = service_info.get("workspaces") if isinstance(service_info, dict) else None
        inferred_ws = workspaces[0] if isinstance(workspaces, list) and len(workspaces) == 1 else None
        return ServiceDiscovery(
            schema_version=SCHEMA_VERSION,
            protocol_version=int(service_info.get("protocolVersion") or expected_protocol_version),
            service_id=str(service_info.get("serviceId") or "explicit-url"),
            pid=None,
            host=host,
            port=port,
            workspace_id=inferred_ws,
            mode=service_info.get("mode") if isinstance(service_info, dict) else None,
            base_url=normalized,
            health=health_payload,
        )

    if workspace_dir is not None:
        raw = _read_discovery_json(workspace_dir)
        _assert_no_secret_fields(raw)
        schema_ver = check_schema_version(raw, supported_version=SCHEMA_VERSION)

        proto = raw.get("protocolVersion")
        if isinstance(proto, bool) or not isinstance(proto, int) or proto < 1:
            raise ValidationError(
                "Discovery record is missing a valid positive integer protocolVersion.",
                code="INVALID_ARGUMENT",
                details={"field": "protocolVersion"},
            )
        if proto != expected_protocol_version:
            raise UpgradeRequiredError(
                f"Workspace service advertises incompatible protocolVersion {proto} (expected {expected_protocol_version}).",
                code="SERVICE_PROTOCOL_INCOMPATIBLE",
                http_status=426,
                retryable=False,
                details={
                    "existingProtocolVersion": proto,
                    "expectedProtocolVersion": expected_protocol_version,
                    "serviceId": raw.get("serviceId"),
                    "workspaceId": raw.get("workspaceId"),
                },
                suggestions=[
                    f"Upgrade/align client and Core service to protocolVersion {expected_protocol_version}.",
                ],
            )

        host = str(raw.get("host") or "")
        port = raw.get("port")
        resolved_base_url = format_loopback_base_url(host, port)  # type: ignore[arg-type]
        service_id = str(raw.get("serviceId") or "").strip()
        workspace_id = str(raw.get("workspaceId") or "").strip() or None
        if not service_id:
            raise ValidationError(
                "Discovery record is missing serviceId.",
                code="INVALID_ARGUMENT",
                details={"field": "serviceId"},
            )

        pid_raw = raw.get("pid")
        pid = pid_raw if isinstance(pid_raw, int) and not isinstance(pid_raw, bool) and pid_raw >= 1 else None

        health_payload = None
        if verify_health:
            health_payload = _probe_health(
                resolved_base_url,
                expected_protocol_version=expected_protocol_version,
                timeout_s=timeout_s,
                transport=transport,
            )
            service_info = health_payload["data"].get("service", {})
            live_service_id = service_info.get("serviceId")
            if live_service_id and live_service_id != service_id:
                raise ServiceUnreachableError(
                    f"Loopback endpoint responded as service {live_service_id} instead of discovery owner {service_id}.",
                    code="SERVICE_UNREACHABLE",
                    retryable=False,
                    details={
                        "expectedServiceId": service_id,
                        "actualServiceId": live_service_id,
                        "reason": "SERVICE_ID_MISMATCH",
                    },
                )
            live_workspaces = service_info.get("workspaces")
            if workspace_id and isinstance(live_workspaces, list) and live_workspaces and workspace_id not in live_workspaces:
                raise ServiceUnreachableError(
                    f'Running service does not host discovered workspace "{workspace_id}".',
                    code="SERVICE_UNREACHABLE",
                    retryable=False,
                    details={"workspaceId": workspace_id, "reason": "WORKSPACE_NOT_HOSTED"},
                )

        return ServiceDiscovery(
            schema_version=schema_ver,
            protocol_version=proto,
            service_id=service_id,
            pid=pid,
            host=host,
            port=int(port),  # type: ignore[arg-type]
            workspace_id=workspace_id,
            mode=str(raw.get("mode")) if raw.get("mode") is not None else None,
            base_url=resolved_base_url,
            started_at=str(raw.get("startedAt")) if raw.get("startedAt") is not None else None,
            heartbeat_at=str(raw.get("heartbeatAt")) if raw.get("heartbeatAt") is not None else None,
            health=health_payload,
        )

    env_url = os.environ.get("MS_SERVICE_URL", "").strip()
    if env_url:
        return discover_service(
            base_url=env_url,
            expected_protocol_version=expected_protocol_version,
            timeout_s=timeout_s,
            verify_health=verify_health,
            transport=transport,
        )

    raise ValidationError(
        "Specify workspace_dir, base_url, or set MS_SERVICE_URL to discover Medical Spatial Core.",
        code="INVALID_ARGUMENT",
        suggestions=[
            "Pass workspace_dir='<path>' to read .service/discovery.json or base_url='http://127.0.0.1:<port>'.",
        ],
    )
