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
