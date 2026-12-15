"""Public subprocess contract tests for the Medical Spatial Python worker."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from typing import Any

WINDOWS_PATH_RE = re.compile(r"[A-Za-z]:\\")
POSIX_HOME_RE = re.compile(r"/(Users|home)/[^/\s]+")


def _run_worker(messages: list[str], extra_env: dict[str, str] | None = None) -> tuple[list[dict[str, Any]], str, int]:
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)

    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.worker"],
        input="\n".join(messages) + "\n",
        capture_output=True,
        text=True,
        timeout=30,
        env=env,
        check=False,
    )
    responses = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    return responses, proc.stderr, proc.returncode


def test_probe_happy_path_and_no_path_leak() -> None:
    responses, stderr, returncode = _run_worker(
        [
            json.dumps({"id": "probe-1", "type": "probe"}),
            json.dumps({"id": "bye-1", "type": "shutdown"}),
        ]
    )

    assert returncode == 0, stderr
    assert len(responses) == 2

    probe = responses[0]
    assert probe["schemaVersion"] == 1
    assert probe["id"] == "probe-1"
    assert probe["ok"] is True
    assert probe["protocolVersion"] == 1
    assert probe["pythonVersion"].startswith("3.12.")

    libs = probe["libraries"]
    for name in ("numpy", "SimpleITK", "vtk", "pydicom", "zstandard"):
        assert name in libs
        assert libs[name] != "unavailable"

    raw_stdout = json.dumps(probe)
    assert not WINDOWS_PATH_RE.search(raw_stdout)
    assert not POSIX_HOME_RE.search(raw_stdout)

    assert responses[1]["ok"] is True
    assert responses[1]["status"] == "shutting_down"


def test_probe_lazy_import_verification() -> None:
    responses, stderr, returncode = _run_worker(
        [
            json.dumps({"id": "probe-imports", "type": "probe", "verifyImports": True}),
            json.dumps({"id": "bye-2", "type": "shutdown"}),
        ]
    )

    assert returncode == 0, stderr
    probe = responses[0]
    assert probe["ok"] is True
    assert set(probe["libraries"].keys()) == {"numpy", "SimpleITK", "vtk", "pydicom", "zstandard"}
    assert all(version != "unavailable" for version in probe["libraries"].values())


def test_malformed_json_and_unsupported_operation_errors() -> None:
    responses, _stderr, returncode = _run_worker(
        [
            "{not-valid-json",
            json.dumps({"id": "unknown-1", "type": "does.not.exist"}),
            json.dumps({"id": "probe-after", "type": "probe"}),
        ]
    )

    assert returncode == 0
    assert len(responses) == 3
    assert responses[0]["ok"] is False
    assert responses[0]["error"]["code"] == "INVALID_ARGUMENT"
    assert responses[1]["ok"] is False
    assert responses[1]["error"]["code"] == "UNSUPPORTED_OPERATION"
    assert responses[2]["ok"] is True
    assert responses[2]["id"] == "probe-after"


def test_protocol_version_override_for_incompatibility_testing() -> None:
    responses, _stderr, returncode = _run_worker(
        [json.dumps({"id": "probe-override", "type": "probe"})],
        extra_env={"MS_WORKER_PROTOCOL_OVERRIDE": "99"},
    )

    assert returncode == 0
    assert responses[0]["ok"] is True
    assert responses[0]["protocolVersion"] == 99


def test_utf8_bom_prefixed_line_is_accepted() -> None:
    responses, stderr, returncode = _run_worker(
        [
            "\ufeff" + json.dumps({"id": "probe-bom", "type": "probe"}),
            json.dumps({"id": "bye-bom", "type": "shutdown"}),
        ]
    )

    assert returncode == 0, stderr
    assert len(responses) == 2
    assert responses[0]["ok"] is True
    assert responses[0]["id"] == "probe-bom"


def test_probe_compute_progress_stderr_staged_binary_and_sandbox(tmp_path: Any) -> None:
    import hashlib
    import pathlib

    vectors_path = (
        pathlib.Path(__file__).resolve().parents[3]
        / "packages"
        / "contracts"
        / "vectors"
        / "operations-v1.json"
    )
    vectors = json.loads(vectors_path.read_text(encoding="utf-8"))
    expected = vectors["probeAsyncCompute"]["expectedWorkerOutput"]
    vec_input = vectors["probeAsyncCompute"]["request"]["input"]

    allowed_root = tmp_path / "allowed"
    staging_dir = allowed_root / "staging" / "job-1"
    outside_dir = tmp_path / "outside"
    staging_dir.mkdir(parents=True, exist_ok=True)
    outside_dir.mkdir(parents=True, exist_ok=True)

    # 1. Happy path: progress 0 -> 50 -> 100 on stdout, diagnostics on stderr, deterministic staged binary
    responses, stderr, returncode = _run_worker(
        [
            json.dumps(
                {
                    "schemaVersion": 1,
                    "id": "compute-1",
                    "type": "operation",
                    "operation": "probe.compute",
                    "payload": {
                        "schemaVersion": 1,
                        "seed": vec_input["seed"],
                        "byteCount": vec_input["byteCount"],
                        "delayMs": 0,
                        "simulateFailure": False,
                        "outputDir": str(staging_dir),
                        "allowedRoot": str(allowed_root),
                    },
                }
            ),
            json.dumps({"schemaVersion": 1, "id": "bye-compute", "type": "shutdown"}),
        ],
        extra_env={"MS_WORKER_ALLOWED_ROOT": str(allowed_root)},
    )

    assert returncode == 0, stderr
    progress_msgs = [m for m in responses if m.get("type") == "progress"]
    assert [m["progress"] for m in progress_msgs] == [0, 50, 100]
    assert all(m["id"] == "compute-1" for m in progress_msgs)

    final_msgs = [m for m in responses if m.get("id") == "compute-1" and "ok" in m]
    assert len(final_msgs) == 1
    final_res = final_msgs[0]
    assert final_res["ok"] is True
    assert final_res["operation"] == "probe.compute"
    assert final_res["data"] == expected

    # Verify stderr diagnostics never polluted stdout JSONL
    assert "[spatial-worker] probe.compute start" in stderr
    assert "[spatial-worker] probe.compute completed" in stderr
    raw_stdout = json.dumps(responses)
    assert not WINDOWS_PATH_RE.search(raw_stdout)
    assert not POSIX_HOME_RE.search(raw_stdout)

    # Verify staged binary exists and matches SHA-256
    staged_file = staging_dir / expected["stagedFileName"]
    assert staged_file.exists()
    staged_bytes = staged_file.read_bytes()
    assert len(staged_bytes) == expected["byteLength"]
    assert hashlib.sha256(staged_bytes).hexdigest() == expected["sha256"]

    # 2. Simulate failure: clean WORKER_FAILED and zero files written
    fail_dir = allowed_root / "staging" / "job-fail"
    fail_dir.mkdir(parents=True, exist_ok=True)
    fail_responses, fail_stderr, fail_rc = _run_worker(
        [
            json.dumps(
                {
                    "schemaVersion": 1,
                    "id": "compute-fail",
                    "type": "operation",
                    "operation": "probe.compute",
                    "payload": {
                        "schemaVersion": 1,
                        "seed": "fail-seed",
                        "byteCount": 64,
                        "delayMs": 0,
                        "simulateFailure": True,
                        "outputDir": str(fail_dir),
                        "allowedRoot": str(allowed_root),
                    },
                }
            ),
            json.dumps({"schemaVersion": 1, "id": "bye-fail", "type": "shutdown"}),
        ],
        extra_env={"MS_WORKER_ALLOWED_ROOT": str(allowed_root)},
    )
    assert fail_rc == 0, fail_stderr
    fail_final = [m for m in fail_responses if m.get("id") == "compute-fail" and "ok" in m][0]
    assert fail_final["ok"] is False
    assert fail_final["error"]["code"] == "WORKER_FAILED"
    assert list(fail_dir.iterdir()) == []

    # 3. Sandbox escape rejection (both allowedRoot & MS_WORKER_ALLOWED_ROOT)
    escape_responses, _escape_stderr, escape_rc = _run_worker(
        [
            json.dumps(
                {
                    "schemaVersion": 1,
                    "id": "compute-escape",
                    "type": "operation",
                    "operation": "probe.compute",
                    "payload": {
                        "schemaVersion": 1,
                        "seed": "escape-seed",
                        "byteCount": 64,
                        "outputDir": str(outside_dir),
                        "allowedRoot": str(allowed_root),
                    },
                }
            ),
            json.dumps({"schemaVersion": 1, "id": "bye-escape", "type": "shutdown"}),
        ],
        extra_env={"MS_WORKER_ALLOWED_ROOT": str(allowed_root)},
    )
    assert escape_rc == 0
    escape_final = [m for m in escape_responses if m.get("id") == "compute-escape" and "ok" in m][0]
    assert escape_final["ok"] is False
    assert escape_final["error"]["code"] == "PERMISSION_DENIED"
    assert not WINDOWS_PATH_RE.search(json.dumps(escape_final))
    assert list(outside_dir.iterdir()) == []

    # 4. Bounded delayMs validation (> 2000 rejected)
    bad_delay_responses, _bd_stderr, bd_rc = _run_worker(
        [
            json.dumps(
                {
                    "schemaVersion": 1,
                    "id": "compute-bad-delay",
                    "type": "operation",
                    "operation": "probe.compute",
                    "payload": {
                        "schemaVersion": 1,
                        "seed": "delay-seed",
                        "byteCount": 64,
                        "delayMs": 5000,
                        "outputDir": str(staging_dir),
                        "allowedRoot": str(allowed_root),
                    },
                }
            ),
        ],
    )
    assert bd_rc == 0
    assert bad_delay_responses[0]["ok"] is False
    assert bad_delay_responses[0]["error"]["code"] == "INVALID_ARGUMENT"
