"""Managed AI model weight preparation & SHA-256 verification adapter (Phase 2 / B5).

Verifies composite required datasets (e.g. 297+008 for liver_fast, 297+008+570 for
liver_segments, 591 for liver_lesions, 008 for liver_vessels, 913 for lung_nodules),
downloads missing weights via TotalSegmentator when requested (verify_only=False),
and computes deterministic SHA-256 integrity digests over cached weight files.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

RESULT_PREFIX = "__AI_WEIGHTS_RESULT__:"
ERROR_PREFIX = "__AI_ERROR__:"


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconf = getattr(stream, "reconfigure", None)
        if callable(reconf):
            try:
                reconf(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _emit_progress(percent: int, phase: str, message: str) -> None:
    print(
        json.dumps(
            {
                "type": "progress",
                "percent": max(0, min(100, int(percent))),
                "phase": phase,
                "message": message,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )


WEIGHT_CHECKPOINT_SUFFIXES = (".pth", ".pt", ".onnx")
WEIGHT_HASHED_SUFFIXES = (".pth", ".pt", ".onnx", ".json")


def _hash_dataset_dir(ds_dir: Path) -> tuple[bool, str | None]:
    """Stream-hash all model weight/config files using the exact canonical format shared with Node."""
    if not ds_dir.is_dir():
        return False, None
    weight_files = sorted(
        (
            p
            for p in ds_dir.rglob("*")
            if p.is_file() and p.suffix.lower() in WEIGHT_HASHED_SUFFIXES
        ),
        key=lambda p: p.relative_to(ds_dir).as_posix(),
    )
    has_non_empty_checkpoint = any(
        p.suffix.lower() in WEIGHT_CHECKPOINT_SUFFIXES and p.stat().st_size > 0
        for p in weight_files
    )
    if not has_non_empty_checkpoint:
        return False, None
    h = hashlib.sha256()
    for wf in weight_files:
        rel = wf.relative_to(ds_dir).as_posix()
        size = wf.stat().st_size
        h.update(f"{rel}\0{size}\0".encode("utf-8"))
        with wf.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
    return True, h.hexdigest()


def main() -> int:
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, help="JSON preparation manifest")
    args = parser.parse_args()

    try:
        manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
        model_id = str(manifest["modelId"])
        weights_root = Path(manifest["weightsRoot"]).expanduser().resolve()
        verify_only = bool(manifest.get("verifyOnly", False))
        datasets: list[dict[str, Any]] = list(manifest.get("requiredDatasets", []))

        _emit_progress(10, "checking", f"Checking composite weights for {model_id}...")

        os.environ["TOTALSEG_WEIGHTS_PATH"] = str(weights_root)
        checked: list[dict[str, Any]] = []
        missing_tasks: list[tuple[int, str]] = []

        for ds in datasets:
            ds_dir = weights_root / str(ds["datasetPrefix"])
            ready, sha = _hash_dataset_dir(ds_dir)
            checked.append({**ds, "ready": ready, "sha256": sha})
            if not ready:
                missing_tasks.append((int(ds["taskId"]), str(ds["datasetPrefix"])))

        if missing_tasks and not verify_only:
            try:
                from totalsegmentator.libs import download_pretrained_weights  # type: ignore[import-not-found]
            except ImportError as exc:
                print(
                    ERROR_PREFIX
                    + json.dumps(
                        {
                            "code": "WORKER_UNAVAILABLE",
                            "message": "TotalSegmentator is not installed; install optional AI dependencies before downloading weights.",
                        },
                        ensure_ascii=False,
                    ),
                    flush=True,
                )
                return 2

            for idx, (task_id, prefix) in enumerate(missing_tasks):
                pct = 20 + int(60 * idx / max(1, len(missing_tasks)))
                _emit_progress(pct, "downloading", f"Downloading pretrained weights for task {task_id} ({prefix})...")
                download_pretrained_weights(task_id)

            _emit_progress(85, "verifying", "Computing SHA-256 integrity digests over downloaded weights...")
            checked = []
            for ds in datasets:
                ds_dir = weights_root / str(ds["datasetPrefix"])
                ready, sha = _hash_dataset_dir(ds_dir)
                checked.append({**ds, "ready": ready, "sha256": sha})

        all_ready = len(checked) > 0 and all(bool(d["ready"]) for d in checked)
        combined_sha: str | None = None
        if all_ready:
            canonical = json.dumps(
                [
                    {"datasetId": d["datasetId"], "sha256": d["sha256"]}
                    for d in sorted(checked, key=lambda item: str(item["datasetId"]))
                ],
                separators=(",", ":"),
                sort_keys=True,
            ).encode("utf-8")
            combined_sha = hashlib.sha256(canonical).hexdigest()

        _emit_progress(100, "verified", f"Weights check completed for {model_id} (ready={all_ready}).")
        print(
            RESULT_PREFIX
            + json.dumps(
                {
                    "modelId": model_id,
                    "ready": all_ready,
                    "weightsSha256": combined_sha,
                    "datasets": checked,
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        return 0
    except BaseException as exc:
        print(
            ERROR_PREFIX + json.dumps({"code": "WORKER_FAILED", "message": str(exc)[:300]}, ensure_ascii=False),
            flush=True,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
