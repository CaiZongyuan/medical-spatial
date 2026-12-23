"""Allowlisted uv case-script registry and live-streaming subprocess runner.

Every case in `cases/registry.json` binds one or more standard uv Python scripts under
`cases/scripts/`. Users can browse cases, inspect each script's exact Python source code,
adjust declared parameters, and click Run to invoke `uv run` with live streaming stdout/stderr.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

WORKBENCH_ROOT = Path(__file__).resolve().parents[2]
CASES_DIR = WORKBENCH_ROOT / "cases"
SCRIPTS_DIR = CASES_DIR / "scripts"
REGISTRY_PATH = CASES_DIR / "registry.json"

_PROGRESS_RE = re.compile(r"^\[\s*(\d{1,3})%\]\s*\(([^)]+)\)\s*(.*)$")
_RESULT_PREFIX = "__CASE_RESULT__:"


def load_case_registry() -> list[dict[str, Any]]:
    if not REGISTRY_PATH.is_file():
        return []
    raw = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
    return list(raw.get("cases", []))


def list_case_directory(bundles_root: Path) -> list[dict[str, Any]]:
    """Return every registered case enriched with live bundle readiness & surface count."""
    cases = load_case_registry()
    enriched: list[dict[str, Any]] = []
    for case in cases:
        bundle_id = str(case.get("bundleId") or case["id"])
        manifest_path = bundles_root / bundle_id / "manifest.json"
        bundle_ready = False
        surface_count = 0
        model_info: dict[str, Any] | None = None
        if manifest_path.is_file():
            try:
                m = json.loads(manifest_path.read_text(encoding="utf-8"))
                bundle_ready = True
                surface_count = len(m.get("surfaces", []))
                model_info = m.get("model")
            except Exception:
                pass

        scripts_out: list[dict[str, Any]] = []
        for s in case.get("scripts", []):
            cmd_preview = _build_cli_preview(s)
            scripts_out.append({**s, "cliPreview": cmd_preview})

        enriched.append(
            {
                **case,
                "bundleId": bundle_id,
                "bundleReady": bundle_ready,
                "surfaceCount": surface_count,
                "model": model_info,
                "scripts": scripts_out,
            }
        )
    return enriched


def _resolve_case_and_script(case_id: str, script_id: str) -> tuple[dict[str, Any], dict[str, Any], Path]:
    for case in load_case_registry():
        if case.get("id") == case_id:
            for script in case.get("scripts", []):
                if script.get("id") == script_id:
                    script_name = str(script["scriptFile"])
                    if "/" in script_name or "\\" in script_name or ".." in script_name:
                        raise ValueError("Unsafe script filename in registry.")
                    script_path = (SCRIPTS_DIR / script_name).resolve()
                    script_path.relative_to(SCRIPTS_DIR.resolve())
                    if not script_path.is_file():
                        raise FileNotFoundError(f"Registered script not found: {script_name}")
                    return case, script, script_path
            raise KeyError(f"Unknown script '{script_id}' for case '{case_id}'.")
    raise KeyError(f"Unknown case '{case_id}'.")


def _build_cli_preview(script: dict[str, Any], params: dict[str, str] | None = None) -> str:
    parts = [
        "uv run --directory examples/liver-ai-workbench python",
        f"cases/scripts/{script['scriptFile']}",
        *[str(a) for a in script.get("fixedArgs", [])],
    ]
    for spec in script.get("params", []):
        name = str(spec["name"])
        val = (params or {}).get(name, spec.get("default", ""))
        if val:
            parts.append(f"--{name}")
            parts.append(str(val))
    return " ".join(parts)


def get_case_script_source(case_id: str, script_id: str) -> dict[str, Any]:
    case, script, script_path = _resolve_case_and_script(case_id, script_id)
    return {
        "caseId": case["id"],
        "scriptId": script["id"],
        "label": script["label"],
        "scriptFile": f"cases/scripts/{script['scriptFile']}",
        "cliPreview": _build_cli_preview(script),
        "source": script_path.read_text(encoding="utf-8"),
    }


def _validate_and_build_args(
    script: dict[str, Any],
    user_params: dict[str, Any],
    *,
    bundles_root: Path,
    workspace_dir: Path,
) -> list[str]:
    cli_args: list[str] = [str(a) for a in script.get("fixedArgs", [])]
    for spec in script.get("params", []):
        name = str(spec["name"])
        ptype = str(spec.get("type", "text"))
        raw_val = user_params.get(name, spec.get("default", ""))
        val = "" if raw_val is None else str(raw_val).strip()

        if ptype == "select":
            allowed = {str(opt["value"]) for opt in spec.get("options", [])}
            if val not in allowed:
                raise ValueError(f"Invalid value '{val}' for parameter '{name}'. Allowed: {sorted(allowed)}")
            cli_args.extend([f"--{name}", val])
        elif ptype == "text":
            if not val:
                raise ValueError(f"Parameter '{spec.get('label', name)}' is required.")
            if "\x00" in val or "\n" in val or "\r" in val:
                raise ValueError(f"Parameter '{name}' contains disallowed control characters.")
            cli_args.extend([f"--{name}", val])
        else:
            raise ValueError(f"Unsupported parameter type '{ptype}'.")

    cli_args.extend(["--bundles-dir", str(bundles_root), "--workspace-dir", str(workspace_dir)])
    return cli_args


def run_case_script(
    case_id: str,
    script_id: str,
    *,
    params: dict[str, Any],
    bundles_root: Path,
    workspace_dir: Path,
    report: Callable[[int, str, str], None],
    on_log: Callable[[str], None],
) -> dict[str, Any]:
    """Execute an allowlisted case script via `uv run` with live line-by-line log streaming."""
    case, script, script_path = _resolve_case_and_script(case_id, script_id)
    cli_args = _validate_and_build_args(
        script,
        params,
        bundles_root=bundles_root,
        workspace_dir=workspace_dir,
    )

    uv_bin = shutil.which("uv")
    if uv_bin:
        cmd = [uv_bin, "run", "--directory", str(WORKBENCH_ROOT), "python", "-u", str(script_path), *cli_args]
    else:
        cmd = [sys.executable, "-u", str(script_path), *cli_args]

    on_log(f"$ {_build_cli_preview(script, {k: str(v) for k, v in params.items()})}")
    report(3, "launching", f"Launching uv script: {script['scriptFile']}")

    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"

    proc = subprocess.Popen(
        cmd,
        cwd=str(WORKBENCH_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )

    parsed_result: dict[str, Any] | None = None
    assert proc.stdout is not None
    for raw_line in proc.stdout:
        line = raw_line.rstrip("\r\n")
        if not line:
            continue
        if line.startswith(_RESULT_PREFIX):
            try:
                parsed_result = json.loads(line[len(_RESULT_PREFIX) :])
            except json.JSONDecodeError:
                pass
            continue
        on_log(line)
        match = _PROGRESS_RE.match(line)
        if match:
            pct = int(match.group(1))
            phase = match.group(2).strip()
            msg = match.group(3).strip()
            report(pct, phase, msg)

    exit_code = proc.wait()
    if exit_code != 0:
        raise RuntimeError(f"uv script '{script['scriptFile']}' exited with code {exit_code}. See terminal logs above.")

    if parsed_result is not None:
        return parsed_result

    bundle_id = str(case.get("bundleId") or case["id"])
    return {"caseId": bundle_id, "viewerUrl": f"/viewer?case={bundle_id}"}
