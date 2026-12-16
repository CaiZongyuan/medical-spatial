from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

from medical_spatial import (
    AuthenticationError,
    ConflictError,
    JobCancelledError,
    MedicalSpatialClient,
    NetworkTimeoutError,
    PermissionDeniedError,
    UpgradeRequiredError,
    WorkerError,
    contains_local_filesystem_path,
)

TESTS_DIR = Path(__file__).resolve().parent
SDK_DIR = TESTS_DIR.parent
REPO_ROOT = SDK_DIR.parent.parent
LIVE_SERVER_SCRIPT = TESTS_DIR / "helpers" / "live_server.mjs"
TS_PARITY_SCRIPT = TESTS_DIR / "helpers" / "ts_sdk_parity.mjs"
CLI_DIST = REPO_ROOT / "packages" / "cli" / "dist" / "index.js"
SERVER_DIST = REPO_ROOT / "apps" / "server" / "dist" / "service-manager.js"
OPERATIONS_VECTOR_PATH = REPO_ROOT / "packages" / "contracts" / "vectors" / "operations-v1.json"

FORBIDDEN_HEAVY_MODULES = ("vtk", "vtkmodules", "SimpleITK", "numpy", "scipy")


def _clean_local_env() -> dict[str, str]:
    env = dict(os.environ)
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(key, None)
    return env


def _run_cli(args: list[str], *, env_extra: dict[str, str] | None = None) -> tuple[int, str, str]:
    env = _clean_local_env()
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run(
        ["node", str(CLI_DIST), *args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


class LiveServerHandle:
    def __init__(self, proc: subprocess.Popen[str], info: dict[str, Any]) -> None:
        self.proc = proc
        self.info = info

    def send_admin_cmd(self, cmd: dict[str, Any]) -> dict[str, Any]:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.proc.stdin.write(json.dumps(cmd) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        assert line, "Live server closed unexpectedly while waiting for admin response"
        return json.loads(line)


@pytest.fixture(scope="module")
def live_server() -> Any:
    if not SERVER_DIST.is_file() or not CLI_DIST.is_file():
        pytest.skip("Built workspace artifacts (apps/server/dist, packages/cli/dist) are required for live parity tests.")

    proc = subprocess.Popen(
        ["node", str(LIVE_SERVER_SCRIPT)],
        cwd=str(REPO_ROOT),
        env=_clean_local_env(),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    assert proc.stdout is not None
    ready_line = proc.stdout.readline()
    if not ready_line:
        stderr_out = proc.stderr.read() if proc.stderr else ""
        proc.kill()
        raise RuntimeError(f"Live server failed to start:\n{stderr_out}")

    info = json.loads(ready_line)
    assert info.get("ready") is True
    handle = LiveServerHandle(proc, info)
    try:
        yield handle
    finally:
        try:
            handle.send_admin_cmd({"cmd": "SHUTDOWN"})
        except Exception:
            pass
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def _has_leaked_local_path(value: Any) -> bool:
    if isinstance(value, str):
        return contains_local_filesystem_path(value)
    if isinstance(value, list):
        return any(_has_leaked_local_path(item) for item in value)
    if isinstance(value, dict):
        return any(_has_leaked_local_path(v) for v in value.values())
    return False


def test_live_workspace_discovery_health_and_schemas(live_server: LiveServerHandle) -> None:
    info = live_server.info
    with MedicalSpatialClient.connect(
        workspace_dir=info["workspaceDir"],
        token=info["token"],
    ) as client:
        assert client.base_url == info["baseUrl"]
        assert client.workspace_id == info["workspaceId"]
        assert client.discovery is not None
        assert client.discovery.service_id == info["serviceId"]

        health = client.health()
        assert health["ok"] is True
        assert health["data"]["status"] == "ok"
        assert health["data"]["service"]["protocolVersion"] == 1

        schemas = client.get_schemas()
        assert schemas["schemaVersion"] == 1
        assert "RegularGrid" in schemas["schemas"]

        ws = client.workspace_inspect()
        assert ws["workspaceId"] == info["workspaceId"]
        assert ws["protocolVersion"] == 1
        assert not _has_leaked_local_path(ws)


def test_three_entrypoint_exact_parity_python_ts_cli(
    live_server: LiveServerHandle,
    tmp_path: Path,
) -> None:
    info = live_server.info
    vol_idem_key = "ms58-3way-parity-vol-01"
    vol_ref_str = f"{info['volumeRef']['id']}@{info['volumeRef']['revision']}"
    seg_ref_str = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"

    # --- 1. Python SDK ---
    with MedicalSpatialClient.connect(
        workspace_dir=info["workspaceDir"],
        token=info["token"],
    ) as client:
        project = client.projects.open(info["projectId"])
        py_ops = [
            {
                "id": op["id"],
                "version": op["version"],
                "mode": op["mode"],
                "effect": op["effect"],
                "idempotencyRequired": op["idempotencyRequired"],
            }
            for op in client.list_operations()
        ]
        py_proj_inspect = project.inspect()
        py_vol_rev = project.artifacts.inspect(vol_ref_str)
        py_seg_rev = project.artifacts.inspect(seg_ref_str)
        py_seg_inspect = project.segmentations.inspect(seg_ref_str)

        py_vol = project.spatial.volume(
            seg_ref_str,
            idempotency_key=vol_idem_key,
        )
        assert isinstance(py_vol, dict)

        py_slice = project.observations.slice(
            vol_ref_str,
            plane="axial",
            slice_index=5,
            window_width=400,
            window_level=40,
        )
        py_slice_png = project.assets.read(py_slice["image"]["assetId"])
        assert py_slice_png.sha256_verified is True

        py_crop = project.observations.crop(
            vol_ref_str,
            plane="axial",
            slice_index=5,
            crop={"uRange": [2, 12], "vRange": [2, 10]},
            window_width=400,
            window_level=40,
        )
        py_sample = project.observations.sample(
            vol_ref_str,
            voxels_ijk=[[6, 6, 5], [0, 0, 0]],
            roi_ijk=[4, 14, 3, 11, 2, 8],
        )
        py_overlay = project.observations.overlay(
            vol_ref_str,
            seg_ref_str,
            plane="axial",
            slice_index=5,
            segment_ids=["seg-1-block", "seg-2-overlap"],
            opacity=0.5,
            window_width=400,
            window_level=40,
        )

        py_comments = project.comments.list()
        py_comment_detail = project.comments.inspect(info["commentId"])
        py_comment_reloc = project.comments.relocate(info["commentId"])
        py_deliveries = project.comments.list_deliveries()
        py_delivery_detail = project.comments.inspect_delivery(info["deliveryId"])

        py_full_asset = project.assets.read(info["volumeAssetId"])
        assert py_full_asset.status == 200
        assert py_full_asset.sha256_verified is True

        py_range_asset = project.assets.read(info["volumeAssetId"], range_start=16, range_end=79)
        assert py_range_asset.status == 206
        assert py_range_asset.byte_length == 64

    # --- 2. TypeScript SDK ---
    ts_cfg = {
        "baseUrl": info["baseUrl"],
        "token": info["token"],
        "workspaceId": info["workspaceId"],
        "projectId": info["projectId"],
        "volumeRef": info["volumeRef"],
        "segmentationRef": info["segmentationRef"],
        "volumeAssetId": info["volumeAssetId"],
        "commentId": info["commentId"],
        "deliveryId": info["deliveryId"],
        "volumeIdempotencyKey": vol_idem_key,
    }
    ts_proc = subprocess.run(
        ["node", str(TS_PARITY_SCRIPT), json.dumps(ts_cfg)],
        cwd=str(REPO_ROOT),
        env=_clean_local_env(),
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert ts_proc.returncode == 0, f"TS SDK parity helper failed:\n{ts_proc.stderr}"
    ts_res = json.loads(ts_proc.stdout)

    # --- 3. Medical CLI ---
    common = [
        "--url",
        info["baseUrl"],
        "--token",
        info["token"],
        "--workspace",
        info["workspaceId"],
        "--project",
        info["projectId"],
        "--json",
    ]

    def cli_json(cmd_args: list[str]) -> dict[str, Any]:
        rc, out, err = _run_cli([*cmd_args, *common])
        assert rc == 0, f"CLI {' '.join(cmd_args)} failed (rc={rc}):\nstdout={out}\nstderr={err}"
        parsed = json.loads(out)
        assert parsed.get("ok") is True, f"CLI returned ok!=True: {parsed}"
        return parsed["data"]

    cli_ops_raw = cli_json(["operations", "list"])
    cli_ops = [
        {
            "id": op["id"],
            "version": op["version"],
            "mode": op["mode"],
            "effect": op["effect"],
            "idempotencyRequired": op["idempotencyRequired"],
        }
        for op in cli_ops_raw["operations"]
    ]
    cli_vol_rev = cli_json(["artifacts", "get", vol_ref_str])
    cli_seg_rev = cli_json(["artifacts", "get", seg_ref_str])
    cli_vol = cli_json(
        [
            "spatial",
            "volume",
            "--segmentation",
            seg_ref_str,
            "--idempotency-key",
            vol_idem_key,
            "--wait",
        ]
    )
    cli_slice = cli_json(
        [
            "image",
            "slice",
            "--volume",
            vol_ref_str,
            "--plane",
            "axial",
            "--index",
            "5",
            "--ww",
            "400",
            "--wl",
            "40",
        ]
    )
    cli_crop = cli_json(
        [
            "image",
            "crop",
            "--volume",
            vol_ref_str,
            "--plane",
            "axial",
            "--index",
            "5",
            "--u0",
            "2",
            "--u1",
            "12",
            "--v0",
            "2",
            "--v1",
            "10",
            "--ww",
            "400",
            "--wl",
            "40",
        ]
    )
    cli_sample = cli_json(
        [
            "image",
            "sample",
            "--volume",
            vol_ref_str,
            "--voxel",
            "6,6,5",
            "--voxel",
            "0,0,0",
            "--roi",
            "4,14,3,11,2,8",
        ]
    )
    cli_overlay = cli_json(
        [
            "segmentation",
            "overlay",
            "--volume",
            vol_ref_str,
            "--segmentation",
            seg_ref_str,
            "--plane",
            "axial",
            "--index",
            "5",
            "--segments",
            "seg-1-block,seg-2-overlap",
            "--opacity",
            "0.5",
            "--ww",
            "400",
            "--wl",
            "40",
        ]
    )
    cli_comments = cli_json(["comment", "list"])
    cli_comment_inspect = cli_json(["comment", "inspect", "--comment", info["commentId"]])
    cli_comment_reloc = cli_json(["comment", "relocate", "--comment", info["commentId"]])
    cli_deliveries = cli_json(["comment", "list-deliveries"])
    cli_delivery_inspect = cli_json(["comment", "inspect-delivery", "--delivery", info["deliveryId"]])

    cli_full_out = tmp_path / "cli_full.bin"
    cli_range_out = tmp_path / "cli_range.bin"
    cli_full_meta = cli_json(["assets", "read", info["volumeAssetId"], "--out", str(cli_full_out)])
    cli_range_meta = cli_json(
        ["assets", "read", info["volumeAssetId"], "--range", "16-79", "--out", str(cli_range_out)]
    )

    # --- Exact 3-Entrypoint Parity Assertions ---

    # 1. Operation catalog
    assert py_ops == ts_res["operations"] == cli_ops

    # 2. Project & pinned revisions
    assert py_proj_inspect["projectId"] == ts_res["projectInspect"]["projectId"] == info["projectId"]
    assert py_proj_inspect["project"]["name"] == ts_res["projectInspect"]["name"]
    assert py_proj_inspect["availableOperationIds"] == ts_res["projectInspect"]["availableOperationIds"]
    assert py_vol_rev["artifactRef"] == ts_res["volumeRevision"]["artifactRef"] == cli_vol_rev["artifactRef"]
    assert (
        py_vol_rev["revision"]["contentSha256"]
        == ts_res["volumeRevision"]["contentSha256"]
        == cli_vol_rev["revision"]["contentSha256"]
    )
    assert (
        py_seg_rev["revision"]["contentSha256"]
        == ts_res["segmentationRevision"]["contentSha256"]
        == cli_seg_rev["revision"]["contentSha256"]
    )
    assert [s["segmentId"] for s in py_seg_inspect["segments"]] == ts_res["segmentationRevision"]["segmentIds"]

    # 3. Spatial Volume statistics, units & shared jobId (replayed across all 3 entrypoints!)
    assert py_vol["jobId"] == ts_res["spatialVolume"]["jobId"] == cli_vol["jobId"]
    assert ts_res["spatialVolume"]["replayed"] is True
    assert py_vol["algorithmId"] == ts_res["spatialVolume"]["algorithmId"]
    assert py_vol["definition"] == ts_res["spatialVolume"]["definition"]
    assert py_vol["voxelVolumeMm3"] == ts_res["spatialVolume"]["voxelVolumeMm3"] == 0.75
    assert py_vol["affineDeterminant"] == ts_res["spatialVolume"]["affineDeterminant"] == 0.75

    def _norm_segments(segs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            {
                "segmentId": s["segmentId"],
                "voxelCount": s["voxelCount"],
                "volumeMm3": s["volumeMm3"],
                "volumeMl": s["volumeMl"],
                "isEmpty": s["isEmpty"],
                "sourceLogicalMaskSha256": s["sourceLogicalMaskSha256"],
            }
            for s in segs
        ]

    py_segs = _norm_segments(py_vol["segments"])
    ts_segs = ts_res["spatialVolume"]["segments"]
    cli_segs = _norm_segments(cli_vol["result"]["segments"])
    assert py_segs == ts_segs == cli_segs
    assert [(s["segmentId"], s["voxelCount"], s["volumeMm3"], s["volumeMl"]) for s in py_segs] == [
        ("seg-1-block", 480, 360.0, 0.36),
        ("seg-2-overlap", 200, 150.0, 0.15),
        ("seg-3-empty", 0, 0.0, 0.0),
    ]

    # 4. Observations (slice, crop, sample, overlay)
    assert py_slice["image"]["sha256"] == ts_res["observations"]["slice"]["imageSha256"] == cli_slice["image"]["sha256"]
    assert py_slice["originLPS"] == ts_res["observations"]["slice"]["originLPS"] == cli_slice["originLPS"]
    assert py_slice["stepULPS"] == ts_res["observations"]["slice"]["stepULPS"] == cli_slice["stepULPS"]
    assert py_slice["stepVLPS"] == ts_res["observations"]["slice"]["stepVLPS"] == cli_slice["stepVLPS"]
    assert py_slice_png.computed_sha256 == ts_res["observations"]["slice"]["pngComputedSha256"]
    assert py_slice_png.byte_length == ts_res["observations"]["slice"]["pngByteLength"]

    assert py_crop["image"]["sha256"] == ts_res["observations"]["crop"]["imageSha256"] == cli_crop["image"]["sha256"]
    assert py_crop["originLPS"] == ts_res["observations"]["crop"]["originLPS"] == cli_crop["originLPS"]

    assert py_sample["displayWindowLevelApplied"] is False
    assert py_sample["unit"] == ts_res["observations"]["sample"]["unit"] == cli_sample["unit"] == "HU"
    assert [s["calibratedValue"] for s in py_sample["samples"]] == [80.0, -1000.0]
    assert [s["calibratedValue"] for s in py_sample["samples"]] == [
        s["calibratedValue"] for s in ts_res["observations"]["sample"]["samples"]
    ] == [s["calibratedValue"] for s in cli_sample["samples"]]
    assert py_sample["roiStats"]["count"] == ts_res["observations"]["sample"]["roiStats"]["count"] == 480
    assert py_sample["roiStats"]["mean"] == ts_res["observations"]["sample"]["roiStats"]["mean"] == 80.0

    assert py_overlay["image"]["sha256"] == ts_res["observations"]["overlay"]["imageSha256"] == cli_overlay["image"]["sha256"]
    assert py_overlay["hitCountsOnSlice"] == ts_res["observations"]["overlay"]["hitCountsOnSlice"] == cli_overlay["hitCountsOnSlice"]
    assert py_overlay["overlapPixelCount"] == ts_res["observations"]["overlay"]["overlapPixelCount"] == cli_overlay["overlapPixelCount"]

    # 5. Spatial comments & deliveries
    assert py_comments["totalCount"] == ts_res["comments"]["totalCount"] == cli_comments["totalCount"] == 1
    assert (
        py_comment_detail["comment"]["anchor"]["voxelSetSha256"]
        == ts_res["comments"]["anchorVoxelSetSha256"]
        == cli_comment_inspect["comment"]["anchor"]["voxelSetSha256"]
    )
    assert py_comment_reloc["voxelParityVerified"] is True
    assert (
        py_comment_reloc["recomputedVoxelSetSha256"]
        == ts_res["comments"]["relocateVoxelSetSha256"]
        == cli_comment_reloc["recomputedVoxelSetSha256"]
    )
    assert py_deliveries["totalCount"] == ts_res["comments"]["deliveriesCount"] == cli_deliveries["totalCount"] == 1
    assert (
        py_delivery_detail["delivery"]["deliveryId"]
        == ts_res["comments"]["deliveryId"]
        == cli_delivery_inspect["delivery"]["deliveryId"]
    )
    assert (
        py_delivery_detail["delivery"]["deliveryStatus"]
        == ts_res["comments"]["deliveryStatus"]
        == cli_delivery_inspect["delivery"]["deliveryStatus"]
        == "pending"
    )

    # 6. Binary asset full & RFC 9110 Range read byte-for-byte parity
    cli_full_bytes = cli_full_out.read_bytes()
    cli_range_bytes = cli_range_out.read_bytes()
    assert py_full_asset.byte_length == ts_res["assets"]["fullByteLength"] == len(cli_full_bytes)
    assert (
        py_full_asset.computed_sha256
        == ts_res["assets"]["fullComputedSha256"]
        == hashlib.sha256(cli_full_bytes).hexdigest()
        == info["volumeAssetSha256"]
    )
    assert cli_full_meta["status"] == 200
    assert py_range_asset.status == ts_res["assets"]["rangeStatus"] == cli_range_meta["status"] == 206
    assert (
        py_range_asset.content_range
        == ts_res["assets"]["rangeContentRange"]
        == cli_range_meta["contentRange"]
    )
    assert py_range_asset.data.hex() == ts_res["assets"]["rangeHex"] == cli_range_bytes.hex()
    assert py_range_asset.data == py_full_asset.data[16:80]


def test_live_version_negotiation_426_and_operations_vectors(live_server: LiveServerHandle) -> None:
    info = live_server.info
    vectors = json.loads(OPERATIONS_VECTOR_PATH.read_text(encoding="utf-8"))

    # Protocol version mismatch -> HTTP 426 UpgradeRequiredError
    with MedicalSpatialClient(
        info["baseUrl"],
        token=info["token"],
        workspace_id=info["workspaceId"],
        protocol_version=99,
    ) as bad_proto:
        with pytest.raises(UpgradeRequiredError) as exc_info:
            bad_proto.health()
        assert exc_info.value.http_status == 426
        assert exc_info.value.code == "SERVICE_PROTOCOL_INCOMPATIBLE"
        assert exc_info.value.retryable is False
        assert exc_info.value.details is not None
        assert exc_info.value.details["supportedProtocolVersion"] == 1

    # Schema version mismatch -> HTTP 426 UpgradeRequiredError
    with MedicalSpatialClient(
        info["baseUrl"],
        token=info["token"],
        workspace_id=info["workspaceId"],
        schema_version=99,
    ) as bad_schema:
        with pytest.raises(UpgradeRequiredError) as exc_info:
            bad_schema.list_operations()
        assert exc_info.value.http_status == 426
        assert exc_info.value.code == "UNSUPPORTED_SCHEMA_VERSION"
        assert exc_info.value.details is not None
        assert exc_info.value.details["supportedSchemaVersion"] == 1

    # Shared operations-v1.json vectors against live Core + Python Spatial Worker
    with MedicalSpatialClient(
        info["baseUrl"],
        token=info["token"],
        workspace_id=info["workspaceId"],
        project_id=info["projectId"],
    ) as client:
        sync_vec = vectors["probeSyncRead"]
        sync_res = client.execute_operation(
            sync_vec["operationId"],
            sync_vec["request"]["input"],
        )
        assert sync_res["ok"] is True
        assert sync_res["data"]["echo"] == "hello-medical-spatial"
        assert sync_res["data"]["workspaceId"] == info["workspaceId"]

        async_vec = vectors["probeAsyncCompute"]
        submit = client.execute_operation(
            async_vec["operationId"],
            async_vec["request"]["input"],
            idempotency_key="py-vec-async-01",
            expected_latest_revision=0,
        )
        job_id = submit["jobId"]
        completed = client.jobs.wait(job_id, raise_on_failure=True)
        assert completed["status"] == "succeeded"
        assert completed["result"]["sha256"] == async_vec["expectedWorkerOutput"]["sha256"]
        assert completed["result"]["checksumHex"] == async_vec["expectedWorkerOutput"]["checksumHex"]

        # Same key + same input replays original jobId even after revision advanced
        replayed = client.execute_operation(
            async_vec["operationId"],
            async_vec["request"]["input"],
            idempotency_key="py-vec-async-01",
            expected_latest_revision=0,
        )
        assert replayed["replayed"] is True
        assert replayed["jobId"] == job_id

        # Same key + mutated input -> 409 IDEMPOTENCY_CONFLICT
        mutated = dict(async_vec["request"]["input"])
        mutated["seed"] = "ms10-vector-seed-MUTATED"
        with pytest.raises(ConflictError) as conflict_exc:
            client.execute_operation(
                async_vec["operationId"],
                mutated,
                idempotency_key="py-vec-async-01",
            )
        assert conflict_exc.value.http_status == 409
        assert conflict_exc.value.code == "IDEMPOTENCY_CONFLICT"

        # New key + stale expectedLatestRevision -> 409 REVISION_CONFLICT
        with pytest.raises(ConflictError) as rev_exc:
            client.execute_operation(
                async_vec["operationId"],
                async_vec["request"]["input"],
                idempotency_key="py-vec-async-02-stale",
                expected_latest_revision=0,
            )
        assert rev_exc.value.http_status == 409
        assert rev_exc.value.code == "REVISION_CONFLICT"

        # Worker simulated failure -> WorkerError WORKER_FAILED
        fail_submit = client.execute_operation(
            async_vec["operationId"],
            async_vec["simulateFailureRequest"]["input"],
            idempotency_key="py-vec-async-fail-01",
        )
        with pytest.raises(WorkerError) as worker_exc:
            client.jobs.resume(fail_submit["jobId"])
        assert worker_exc.value.code == "WORKER_FAILED"


def test_live_four_public_recovery_paths(live_server: LiveServerHandle) -> None:
    info = live_server.info
    seg_ref_str = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"

    # --- Recovery Path 1: Network timeout + safe same-key idempotent retry ---
    # Start a tiny loopback TCP proxy that delays the first HTTP response so httpx times out
    # AFTER Core receives the request, then prove same-key retry returns the exact original jobId!
    import httpx

    target_url = info["baseUrl"]
    delay_first = {"pending": True}

    class SlowOnceProxyHandler(BaseHTTPRequestHandler):
        def log_message(self, _format: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length > 0 else b""
            fwd_headers = {
                k: v
                for k, v in self.headers.items()
                if k.lower() not in {"host", "content-length"}
            }
            with httpx.Client(trust_env=False, timeout=15.0) as fwd:
                resp = fwd.post(f"{target_url}{self.path}", content=body, headers=fwd_headers)
            if delay_first["pending"]:
                delay_first["pending"] = False
                time.sleep(0.45)
            try:
                self.send_response(resp.status_code)
                for k, v in resp.headers.items():
                    if k.lower() not in {"transfer-encoding", "connection", "content-encoding"}:
                        self.send_header(k, v)
                self.end_headers()
                self.wfile.write(resp.content)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    proxy_server = HTTPServer(("127.0.0.1", 0), SlowOnceProxyHandler)
    proxy_port = proxy_server.server_address[1]
    proxy_thread = threading.Thread(target=proxy_server.serve_forever, daemon=True)
    proxy_thread.start()
    try:
        timeout_key = "ms58-live-timeout-retry-01"
        with MedicalSpatialClient(
            f"http://127.0.0.1:{proxy_port}",
            token=info["token"],
            workspace_id=info["workspaceId"],
            project_id=info["projectId"],
            timeout_s=0.12,
        ) as timeout_client:
            with pytest.raises(NetworkTimeoutError) as to_exc:
                timeout_client.spatial.submit_volume(
                    seg_ref_str,
                    segment_id="seg-1-block",
                    idempotency_key=timeout_key,
                    timeout_s=0.12,
                )
            assert to_exc.value.code == "NETWORK_TIMEOUT"
            assert to_exc.value.retryable is True
            assert to_exc.value.operation_id == "spatial.volume"

        # Retry directly against Core with the EXACT SAME idempotency_key -> replayed original job!
        with MedicalSpatialClient(
            info["baseUrl"],
            token=info["token"],
            workspace_id=info["workspaceId"],
            project_id=info["projectId"],
        ) as recovered_client:
            retry_handle = recovered_client.spatial.submit_volume(
                seg_ref_str,
                segment_id="seg-1-block",
                idempotency_key=timeout_key,
            )
            assert retry_handle.replayed is True
            retry_res = retry_handle.result()
            assert retry_res["segments"][0]["voxelCount"] == 480
            assert retry_res["segments"][0]["volumeMm3"] == 360.0
    finally:
        proxy_server.shutdown()
        proxy_server.server_close()

    # --- Recovery Path 2: Auth failure & live token revocation -> set_token() recovery ---
    with MedicalSpatialClient(
        info["baseUrl"],
        token="invalid-token-xyz",
        workspace_id=info["workspaceId"],
        project_id=info["projectId"],
    ) as auth_client:
        with pytest.raises(AuthenticationError) as e401:
            auth_client.projects.inspect()
        assert e401.value.http_status == 401
        assert e401.value.code == "UNAUTHORIZED"

        # Switch to restricted token -> 403 PERMISSION_DENIED on unauthorized project
        auth_client.set_token(info["restrictedToken"])
        with pytest.raises(PermissionDeniedError) as e403:
            auth_client.projects.inspect()
        assert e403.value.http_status == 403
        assert e403.value.code == "PERMISSION_DENIED"

        # Switch to live revocable token -> succeeds -> revoke on server -> 401 -> set_token(fresh) -> recovers!
        auth_client.set_token(info["revocableToken"])
        before_revoke = auth_client.projects.inspect()
        assert before_revoke["projectId"] == info["projectId"]

        revoke_ack = live_server.send_admin_cmd({"cmd": "REVOKE_TOKEN", "token": info["revocableToken"]})
        assert revoke_ack["revoked"] is True

        with pytest.raises(AuthenticationError) as revoked_exc:
            auth_client.projects.inspect()
        assert revoked_exc.value.http_status == 401
        assert revoked_exc.value.code == "UNAUTHORIZED"

        fresh_ack = live_server.send_admin_cmd({"cmd": "ISSUE_TOKEN", "actorId": "ms58-reauth"})
        auth_client.set_token(fresh_ack["token"])
        after_recover = auth_client.projects.inspect()
        assert after_recover["projectId"] == info["projectId"]

    # --- Recovery Path 3: Job cancellation ---
    with MedicalSpatialClient(
        info["baseUrl"],
        token=info["token"],
        workspace_id=info["workspaceId"],
        project_id=info["projectId"],
    ) as cancel_client:
        submitted = cancel_client.execute_operation(
            "probe.asyncCompute",
            {
                "seed": "ms58-cancel-target",
                "byteCount": 256,
                "delayMs": 1800,
                "simulateFailure": False,
                "artifactId": "probe-cancel-art",
            },
            idempotency_key="ms58-cancel-job-01",
        )
        cancel_job_id = submitted["jobId"]
        cancel_client.jobs.cancel(cancel_job_id)
        terminal = cancel_client.jobs.wait(cancel_job_id, timeout_s=15.0)
        assert terminal["status"] == "cancelled"

        with pytest.raises(JobCancelledError) as jc_exc:
            cancel_client.jobs.resume(cancel_job_id)
        assert jc_exc.value.code == "CANCELLED"
        assert jc_exc.value.operation_id == "probe.asyncCompute"
        assert jc_exc.value.details is not None
        assert jc_exc.value.details["jobId"] == cancel_job_id

    # --- Recovery Path 4: Process restart / job resume in brand-new Python subprocess ---
    submit_script = """
import json, sys
from medical_spatial import MedicalSpatialClient

cfg = json.loads(sys.argv[1])
with MedicalSpatialClient.connect(workspace_dir=cfg["workspaceDir"], token=cfg["token"]) as client:
    project = client.projects.open(cfg["projectId"])
    handle = project.spatial.volume(
        cfg["segRef"],
        segment_id="seg-1-block",
        idempotency_key="ms58-proc-restart-vol-01",
        wait=False,
    )
    print(json.dumps({"jobId": handle.job_id}))
"""
    resume_script = """
import json, sys
from medical_spatial import MedicalSpatialClient

cfg = json.loads(sys.argv[1])
with MedicalSpatialClient.connect(workspace_dir=cfg["workspaceDir"], token=cfg["token"]) as client:
    job = client.jobs.resume(cfg["jobId"], timeout_s=30.0)
    heavy = [m for m in ("vtk", "vtkmodules", "SimpleITK", "numpy", "scipy") if m in sys.modules]
    print(json.dumps({
        "jobId": job["jobId"],
        "status": job["status"],
        "segment": job["result"]["segments"][0],
        "loadedHeavyModules": heavy,
    }))
"""
    sub_env = _clean_local_env()
    p1 = subprocess.run(
        [
            sys.executable,
            "-c",
            submit_script,
            json.dumps(
                {
                    "workspaceDir": info["workspaceDir"],
                    "token": info["token"],
                    "projectId": info["projectId"],
                    "segRef": seg_ref_str,
                }
            ),
        ],
        env=sub_env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert p1.returncode == 0, f"Subprocess 1 submit failed:\n{p1.stderr}"
    submitted_job_id = json.loads(p1.stdout)["jobId"]

    # Subprocess 1 has completely exited; Subprocess 2 attaches purely via workspace discovery + jobId!
    p2 = subprocess.run(
        [
            sys.executable,
            "-c",
            resume_script,
            json.dumps(
                {
                    "workspaceDir": info["workspaceDir"],
                    "token": info["token"],
                    "jobId": submitted_job_id,
                }
            ),
        ],
        env=sub_env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert p2.returncode == 0, f"Subprocess 2 resume failed:\n{p2.stderr}"
    resumed = json.loads(p2.stdout)
    assert resumed["jobId"] == submitted_job_id
    assert resumed["status"] == "succeeded"
    assert resumed["segment"]["voxelCount"] == 480
    assert resumed["segment"]["volumeMm3"] == 360.0
    assert resumed["segment"]["volumeMl"] == 0.36
    assert resumed["loadedHeavyModules"] == []


def test_zero_heavy_modules_loaded_after_full_live_suite() -> None:
    loaded = [mod for mod in FORBIDDEN_HEAVY_MODULES if mod in sys.modules]
    assert loaded == [], f"Unexpected heavy modules loaded in SDK process: {loaded}"
