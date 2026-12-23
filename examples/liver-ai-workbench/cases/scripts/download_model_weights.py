"""Runnable uv script: Download TotalSegmentator pretrained weights on demand.

Usage:
    uv run --directory examples/liver-ai-workbench python cases/scripts/download_model_weights.py --model liver_vessels
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from liver_ai_workbench.catalog import download_totalseg_weights
from liver_ai_workbench.core_bridge import DEFAULT_REPO_ROOT


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        reconf = getattr(stream, "reconfigure", None)
        if callable(reconf):
            try:
                reconf(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--model",
        required=True,
        choices=["liver_vessels", "liver_fast", "liver_segments", "lung_nodules", "total_fast"],
    )
    parser.add_argument("--bundles-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-bundles"))
    args = parser.parse_args()

    bundles_root = Path(args.bundles_dir).expanduser().resolve()

    def progress(pct: int, phase: str, msg: str) -> None:
        print(f"[{pct:3d}%] ({phase}) {msg}", flush=True)

    result = download_totalseg_weights(args.model, bundles_root=bundles_root, report=progress)
    progress(100, "done", f"模型权重已下载并校验就绪：{args.model}")
    print("__CASE_RESULT__:" + json.dumps({"modelId": args.model, "ready": True}, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
