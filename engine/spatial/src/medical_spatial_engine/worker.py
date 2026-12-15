"""Stdio JSONL entrypoint for the Medical Spatial Python worker."""

from __future__ import annotations

import json
import os
import signal
import sys
from typing import TextIO

from .protocol import (
    ensure_default_thread_limits,
    handle_message,
)


def run_stdio_loop(stdin: TextIO, stdout: TextIO, stderr: TextIO) -> int:
    """Serve line-delimited JSON requests until EOF or explicit shutdown."""
    ensure_default_thread_limits()
    for raw_line in stdin:
        line = raw_line.lstrip("\ufeff").strip()
        if not line:
            continue

        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            response = {
                "schemaVersion": 1,
                "id": None,
                "ok": False,
                "error": {
                    "code": "INVALID_ARGUMENT",
                    "message": "Malformed JSON request.",
                    "retryable": False,
                },
            }
            stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
            stdout.flush()
            continue

        def _emit_progress(msg: dict[str, object]) -> None:
            stdout.write(json.dumps(msg, separators=(",", ":")) + "\n")
            stdout.flush()

        def _emit_stderr(diag_line: str) -> None:
            stderr.write(diag_line.rstrip("\n") + "\n")
            stderr.flush()

        response, should_exit = handle_message(
            payload,
            emit_progress=_emit_progress,
            emit_stderr=_emit_stderr,
        )
        stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
        stdout.flush()

        if should_exit:
            stderr.write("[spatial-worker] shutdown acknowledged\n")
            stderr.flush()
            return 0

    stderr.write("[spatial-worker] stdin closed; exiting cleanly\n")
    stderr.flush()
    return 0


def main() -> int:
    def _handle_signal(_signum: int, _frame: object) -> None:
        sys.stderr.write("[spatial-worker] received termination signal; exiting\n")
        sys.stderr.flush()
        raise SystemExit(0)

    signal.signal(signal.SIGINT, _handle_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_signal)

    try:
        return run_stdio_loop(sys.stdin, sys.stdout, sys.stderr)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 0


if __name__ == "__main__":
    raise SystemExit(main())
