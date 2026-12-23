"""Runnable uv case script: Fetch & verify 76 real IDC LUNG1-215 DICOM files -> Core import -> VTK 3D -> optional AI.

Execute directly or trigger from the Workbench UI:
    uv run --directory examples/liver-ai-workbench python cases/scripts/run_idc_lung_case.py
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from liver_ai_workbench.catalog import prepare_catalog_case, save_workbench_config
from liver_ai_workbench.core_bridge import DEFAULT_REPO_ROOT


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-ai", default="false", choices=["true", "false"])
    parser.add_argument("--backend", default=None, choices=["totalsegmentator", "heuristic-smoke", "http"])
    parser.add_argument("--device", default=None, choices=["auto", "gpu", "cpu"])
    parser.add_argument("--bundles-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-bundles"))
    parser.add_argument("--workspace-dir", default=str(DEFAULT_REPO_ROOT / ".scratch" / "liver-ai-workspace"))
    args = parser.parse_args()

    bundles_root = Path(args.bundles_dir).expanduser().resolve()
    workspace_dir = Path(args.workspace_dir).expanduser().resolve()

    if args.backend or args.device:
        save_workbench_config(
            bundles_root,
            {k: v for k, v in {"backend": args.backend, "device": args.device}.items() if v is not None},
        )

    def progress(pct: int, phase: str, msg: str) -> None:
        print(f"[{pct:3d}%] ({phase}) {msg}", flush=True)

    result = prepare_catalog_case(
        "idc-nsclc-lung1-215",
        bundles_root=bundles_root,
        workspace_dir=workspace_dir,
        run_ai=(args.run_ai == "true"),
        report=progress,
    )
    progress(100, "done", f"Completed IDC LUNG1-215 ({result['surfaceCount']} VTK 3D surfaces).")
    print("__CASE_RESULT__:" + json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
