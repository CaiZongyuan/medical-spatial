from __future__ import annotations

import hashlib

import httpx
import pytest

from medical_spatial import (
    AuthenticationError,
    ConflictError,
    JobCancelledError,
    MedicalSpatialClient,
    NetworkTimeoutError,
    NotFoundError,
    PermissionDeniedError,
    UpgradeRequiredError,
    ValidationError,
)


def test_network_timeout_and_same_key_idempotent_retry() -> None:
    attempts = {"count": 0}
    seen_keys: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        attempts["count"] += 1
        seen_keys.append(req.headers.get("Idempotency-Key", ""))
        if attempts["count"] == 1:
            raise httpx.ReadTimeout("simulated network timeout", request=req)
        return httpx.Response(
            202,
            json={
                "ok": True,
                "operationId": "spatial.volume",
                "operationVersion": "1.0.0",
                "jobId": "job-retry-001",
                "status": "queued",
                "replayed": False,
            },
        )

    with MedicalSpatialClient(
        "http://127.0.0.1:45820",
        token="tok-1",
        workspace_id="ws-1",
        project_id="proj-1",
        timeout_s=0.05,
        transport=httpx.MockTransport(handler),
    ) as client:
        key = "idem-timeout-retry-01"
        with pytest.raises(NetworkTimeoutError) as exc_info:
            client.spatial.submit_volume("seg-1@1", idempotency_key=key, timeout_s=0.05)

        err = exc_info.value
        assert err.code == "NETWORK_TIMEOUT"
        assert err.retryable is True
        assert err.operation_id == "spatial.volume"
        assert err.details is not None
        assert err.details["timeoutSeconds"] == 0.05
        assert len(err.suggestions) >= 1

        # Safe retry with identical idempotency_key
        handle = client.spatial.submit_volume("seg-1@1", idempotency_key=key, timeout_s=5.0)
        assert handle.job_id == "job-retry-001"
        assert seen_keys == [key, key]


def test_auth_error_and_set_token_recovery() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        auth = req.headers.get("Authorization")
        if auth == "Bearer tok-revoked":
            return httpx.Response(
                401,
                json={
                    "ok": False,
                    "operationId": "operations.list",
                    "error": {
                        "code": "UNAUTHORIZED",
                        "message": "Token has been revoked.",
                        "details": {"reason": "REVOKED"},
                        "retryable": False,
                        "suggestions": ["Re-authenticate and call set_token()."],
                    },
                },
            )
        if auth == "Bearer tok-fresh":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "operationId": "operations.list",
                    "data": {"schemaVersion": 1, "operations": []},
                },
            )
        return httpx.Response(
            403,
            json={
                "ok": False,
                "operationId": "operations.list",
                "error": {
                    "code": "PERMISSION_DENIED",
                    "message": "Forbidden scope.",
                    "retryable": False,
                },
            },
        )

    with MedicalSpatialClient(
        "http://127.0.0.1:45821",
        token="tok-revoked",
        workspace_id="ws-1",
        transport=httpx.MockTransport(handler),
    ) as client:
        with pytest.raises(AuthenticationError) as exc_info:
            client.list_operations()
        assert exc_info.value.code == "UNAUTHORIZED"
        assert exc_info.value.http_status == 401
        assert exc_info.value.details == {"reason": "REVOKED"}
        assert exc_info.value.operation_id == "operations.list"

        client.set_token("tok-forbidden")
        with pytest.raises(PermissionDeniedError) as perm_exc:
            client.list_operations()
        assert perm_exc.value.http_status == 403
        assert perm_exc.value.code == "PERMISSION_DENIED"

        client.set_token("tok-fresh")
        assert client.list_operations() == []


def test_404_409_426_and_job_cancelled_exceptions() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/v1/operations/unknown.op":
            return httpx.Response(
                404,
                json={
                    "ok": False,
                    "operationId": "unknown.op",
                    "error": {
                        "code": "RESOURCE_NOT_FOUND",
                        "message": 'Operation "unknown.op" is not registered.',
                        "details": {"operationId": "unknown.op"},
                        "retryable": False,
                    },
                },
            )
        if req.headers.get("X-MS-Protocol-Version") == "99":
            return httpx.Response(
                426,
                json={
                    "ok": False,
                    "error": {
                        "code": "SERVICE_PROTOCOL_INCOMPATIBLE",
                        "message": "Unsupported protocol version 99.",
                        "details": {"supportedProtocolVersion": 1},
                        "retryable": False,
                    },
                },
            )
        if req.url.path == "/v1/jobs/job-cancelled-1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "operationId": "jobs.get",
                    "data": {
                        "schemaVersion": 1,
                        "jobId": "job-cancelled-1",
                        "workspaceId": "ws-1",
                        "projectId": "proj-1",
                        "actorId": "user-1",
                        "operationId": "spatial.volume",
                        "operationName": "spatial.volume",
                        "operationVersion": "1.0.0",
                        "idempotencyKey": "k-1",
                        "inputHash": "0" * 64,
                        "status": "cancelled",
                        "progress": None,
                        "result": None,
                        "receipt": None,
                        "error": {
                            "code": "CANCELLED",
                            "message": "Job was cancelled by caller.",
                            "retryable": False,
                        },
                        "createdAt": "2026-12-16T06:00:00.000Z",
                        "updatedAt": "2026-12-16T06:00:01.000Z",
                        "completedAt": "2026-12-16T06:00:01.000Z",
                    },
                },
            )
        return httpx.Response(
            409,
            json={
                "ok": False,
                "operationId": "project.create",
                "error": {
                    "code": "IDEMPOTENCY_CONFLICT",
                    "message": "Conflicting payload for idempotency key.",
                    "retryable": False,
                },
            },
        )

    transport = httpx.MockTransport(handler)
    with MedicalSpatialClient(
        "http://127.0.0.1:45822",
        token="tok-1",
        workspace_id="ws-1",
        transport=transport,
    ) as client:
        with pytest.raises(NotFoundError) as nf:
            client.describe_operation("unknown.op")
        assert nf.value.http_status == 404
        assert nf.value.code == "RESOURCE_NOT_FOUND"

        with pytest.raises(ConflictError) as cf:
            client.projects.create("Demo", idempotency_key="dup-key")
        assert cf.value.http_status == 409
        assert cf.value.code == "IDEMPOTENCY_CONFLICT"

        with pytest.raises(JobCancelledError) as jc:
            client.jobs.resume("job-cancelled-1")
        assert jc.value.code == "CANCELLED"
        assert jc.value.operation_id == "spatial.volume"
        assert jc.value.details is not None
        assert jc.value.details["jobId"] == "job-cancelled-1"

    with MedicalSpatialClient(
        "http://127.0.0.1:45822",
        token="tok-1",
        workspace_id="ws-1",
        protocol_version=99,
        transport=transport,
    ) as bad_proto_client:
        with pytest.raises(UpgradeRequiredError) as upg:
            bad_proto_client.health()
        assert upg.value.http_status == 426
        assert upg.value.code == "SERVICE_PROTOCOL_INCOMPATIBLE"


def test_asset_sha256_verification_and_range_headers() -> None:
    raw = bytes(range(128))
    good_sha = hashlib.sha256(raw).hexdigest()
    seen_ranges: list[str | None] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen_ranges.append(req.headers.get("Range"))
        if req.url.path.endswith("/asset-corrupt"):
            return httpx.Response(
                200,
                content=raw,
                headers={
                    "Content-Type": "application/octet-stream",
                    "X-MS-Asset-Sha256": "0" * 64,
                    "Accept-Ranges": "bytes",
                },
            )
        if req.headers.get("Range") == "bytes=10-29":
            chunk = raw[10:30]
            return httpx.Response(
                206,
                content=chunk,
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Range": "bytes 10-29/128",
                    "X-MS-Asset-Sha256": good_sha,
                    "Accept-Ranges": "bytes",
                },
            )
        return httpx.Response(
            200,
            content=raw,
            headers={
                "Content-Type": "application/octet-stream",
                "X-MS-Asset-Sha256": good_sha,
                "Accept-Ranges": "bytes",
            },
        )

    with MedicalSpatialClient(
        "http://127.0.0.1:45823",
        token="tok-1",
        workspace_id="ws-1",
        transport=httpx.MockTransport(handler),
    ) as client:
        full = client.assets.read("asset-good")
        assert full.status == 200
        assert full.data == raw
        assert full.sha256_verified is True

        part = client.assets.read("asset-good", range_start=10, range_end=29)
        assert part.status == 206
        assert part.data == raw[10:30]
        assert part.content_range == "bytes 10-29/128"
        assert part.sha256_verified is None

        with pytest.raises(ValidationError) as bad_hash:
            client.assets.read("asset-corrupt")
        assert bad_hash.value.code == "CORRUPT_ASSET"
        assert bad_hash.value.http_status == 422

        assert seen_ranges == [None, "bytes=10-29", None]
