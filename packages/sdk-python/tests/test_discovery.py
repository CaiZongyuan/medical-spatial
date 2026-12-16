from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from medical_spatial import (
    MedicalSpatialClient,
    PermissionDeniedError,
    ServiceUnreachableError,
    UpgradeRequiredError,
    ValidationError,
    contains_local_filesystem_path,
    discover_service,
)


def _health_response(
    *,
    service_id: str = "svc-test001",
    protocol_version: int = 1,
    workspaces: list[str] | None = None,
) -> dict:
    return {
        "ok": True,
        "operationId": "system.health",
        "data": {
            "schemaVersion": 1,
            "status": "ok",
            "service": {
                "name": "medical-spatial-core",
                "version": "0.1.0",
                "runtime": "node",
                "nodeVersion": "v24.18.0",
                "protocolVersion": protocol_version,
                "serviceId": service_id,
                "mode": "standalone",
                "workspaces": workspaces or ["ws-disc-01"],
            },
            "sqlite": {"driver": "node:sqlite", "status": "ok"},
            "worker": {"status": "ok", "protocolVersion": 1, "expectedProtocolVersion": 1},
            "checkedAt": "2026-12-16T06:00:00.000Z",
        },
    }


def _write_discovery(workspace_dir: Path, record: dict, subdir: str = ".service") -> Path:
    svc_dir = workspace_dir / subdir
    svc_dir.mkdir(parents=True, exist_ok=True)
    path = svc_dir / "discovery.json"
    path.write_text(json.dumps(record), encoding="utf-8")
    return path


def test_discover_service_from_workspace_dot_service_record(tmp_path: Path) -> None:
    _write_discovery(
        tmp_path,
        {
            "schemaVersion": 1,
            "protocolVersion": 1,
            "serviceId": "svc-test001",
            "pid": 12345,
            "host": "127.0.0.1",
            "port": 45811,
            "workspaceId": "ws-disc-01",
            "mode": "standalone",
            "startedAt": "2026-12-16T06:00:00.000Z",
            "heartbeatAt": "2026-12-16T06:00:01.000Z",
        },
    )

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/v1/health"
        assert req.headers["X-MS-Protocol-Version"] == "1"
        assert req.headers["X-MS-Schema-Version"] == "1"
        return httpx.Response(200, json=_health_response())

    transport = httpx.MockTransport(handler)
    disc = discover_service(tmp_path, transport=transport)
    assert disc.base_url == "http://127.0.0.1:45811"
    assert disc.workspace_id == "ws-disc-01"
    assert disc.service_id == "svc-test001"
    assert disc.protocol_version == 1

    with MedicalSpatialClient.connect(
        workspace_dir=tmp_path,
        token="tok-abc",
        transport=transport,
    ) as client:
        assert client.base_url == "http://127.0.0.1:45811"
        assert client.workspace_id == "ws-disc-01"
        assert client.discovery is not None
        assert client.discovery.service_id == "svc-test001"


def test_discover_service_rejects_incompatible_protocol_version(tmp_path: Path) -> None:
    _write_discovery(
        tmp_path,
        {
            "schemaVersion": 1,
            "protocolVersion": 2,
            "serviceId": "svc-future",
            "pid": 2222,
            "host": "127.0.0.1",
            "port": 45812,
            "workspaceId": "ws-disc-01",
            "mode": "standalone",
        },
    )
    with pytest.raises(UpgradeRequiredError) as exc_info:
        discover_service(tmp_path, verify_health=False)
    assert exc_info.value.code == "SERVICE_PROTOCOL_INCOMPATIBLE"
    assert exc_info.value.http_status == 426
    assert exc_info.value.retryable is False


def test_discover_service_rejects_secret_fields_and_non_loopback_host(tmp_path: Path) -> None:
    _write_discovery(
        tmp_path,
        {
            "schemaVersion": 1,
            "protocolVersion": 1,
            "serviceId": "svc-leak",
            "pid": 2222,
            "host": "127.0.0.1",
            "port": 45813,
            "workspaceId": "ws-disc-01",
            "authToken": "must-not-exist",
        },
    )
    with pytest.raises(ValidationError) as exc_info:
        discover_service(tmp_path, verify_health=False)
    assert exc_info.value.code == "INVALID_ARGUMENT"

    _write_discovery(
        tmp_path,
        {
            "schemaVersion": 1,
            "protocolVersion": 1,
            "serviceId": "svc-remote",
            "pid": 2222,
            "host": "192.168.1.50",
            "port": 45813,
            "workspaceId": "ws-disc-01",
        },
    )
    with pytest.raises(PermissionDeniedError) as exc_info:
        discover_service(tmp_path, verify_health=False)
    assert exc_info.value.code == "PERMISSION_DENIED"
    assert exc_info.value.http_status == 403

    # Nested secret fields must also be rejected recursively
    _write_discovery(
        tmp_path,
        {
            "schemaVersion": 1,
            "protocolVersion": 1,
            "serviceId": "svc-nested-leak",
            "pid": 2222,
            "host": "127.0.0.1",
            "port": 45813,
            "workspaceId": "ws-disc-01",
            "metadata": {"nested": [{"sessionCookie": "must-not-exist"}]},
        },
    )
    with pytest.raises(ValidationError) as nested_exc:
        discover_service(tmp_path, verify_health=False)
    assert nested_exc.value.code == "INVALID_ARGUMENT"
    assert nested_exc.value.details is not None
    assert "sessionCookie" in nested_exc.value.details["field"]


def test_discover_service_missing_file_never_leaks_local_paths(tmp_path: Path) -> None:
    with pytest.raises(ServiceUnreachableError) as exc_info:
        discover_service(tmp_path)
    err = exc_info.value
    assert err.code == "SERVICE_UNREACHABLE"
    assert err.retryable is True
    serialized = json.dumps(err.to_dict())
    assert not contains_local_filesystem_path(serialized)


def test_discover_service_detects_service_id_mismatch_on_live_health(tmp_path: Path) -> None:
    _write_discovery(
        tmp_path,
        {
            "schemaVersion": 1,
            "protocolVersion": 1,
            "serviceId": "svc-expected",
            "pid": 4321,
            "host": "127.0.0.1",
            "port": 45814,
            "workspaceId": "ws-disc-01",
            "mode": "standalone",
        },
    )
    transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, json=_health_response(service_id="svc-other"))
    )
    with pytest.raises(ServiceUnreachableError) as exc_info:
        discover_service(tmp_path, transport=transport)
    assert exc_info.value.details is not None
    assert exc_info.value.details["reason"] == "SERVICE_ID_MISMATCH"
