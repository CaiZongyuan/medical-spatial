# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "pydicom==3.0.2",
#   "numpy==2.5.5",
# ]
# ///
"""Reproducibly fetch the locked TCIA Colorectal-Liver-Metastases CT + BINARY SEG pair into an empty directory."""

from __future__ import annotations

import argparse
import io
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from typing import Any

import pydicom

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from verify import DEFAULT_MANIFEST, DEFAULT_POLICY, check_blind_eval_policy, verify_directory  # noqa: E402


def _download_bytes(url: str, timeout: int = 300, retries: int = 3) -> bytes:
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "medical-spatial-fixture-fetch/1.0"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(2 * attempt)
    raise RuntimeError(f"Failed to download {url} after {retries} attempts: {last_err}") from last_err


def _extract_series_zip(
    zip_bytes: bytes,
    out_dir: pathlib.Path,
    expected_by_sop: dict[str, str],
    fallback_subdir: str,
) -> list[str]:
    written: list[str] = []
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        for info in zf.infolist():
            if info.is_dir() or not info.filename.lower().endswith(".dcm"):
                continue
            raw = zf.read(info)
            ds = pydicom.dcmread(io.BytesIO(raw), stop_before_pixels=True)
            sop = str(ds.SOPInstanceUID)
            rel = expected_by_sop.get(sop, f"{fallback_subdir}/{sop}.dcm")
            dest = out_dir / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".dcm.tmp")
            tmp.write_bytes(raw)
            tmp.replace(dest)
            written.append(rel)
    return sorted(written)


def fetch_fixture(
    out_dir: pathlib.Path,
    manifest_path: pathlib.Path = DEFAULT_MANIFEST,
    policy_path: pathlib.Path | None = DEFAULT_POLICY,
    force: bool = False,
    timeout: int = 300,
) -> dict[str, Any]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    policy_errors = check_blind_eval_policy(manifest, policy_path)
    if policy_errors:
        return {
            "schemaVersion": 1,
            "status": "fail",
            "fixtureId": manifest.get("fixtureId"),
            "manifestVersion": manifest.get("manifestVersion"),
            "errors": policy_errors,
        }

    if out_dir.exists() and any(out_dir.iterdir()) and not force:
        return {
            "schemaVersion": 1,
            "status": "fail",
            "fixtureId": manifest.get("fixtureId"),
            "manifestVersion": manifest.get("manifestVersion"),
            "errors": [
                {
                    "code": "NON_EMPTY_OUTPUT_DIR",
                    "target": ".",
                    "message": "Output directory is not empty. Provide an empty directory or pass --force.",
                }
            ],
        }

    out_dir.mkdir(parents=True, exist_ok=True)
    api_base = str(manifest["source"]["apiBaseUrl"]).rstrip("/")

    fetched_counts: dict[str, int] = {}
    for modality_key in ("ct", "seg"):
        series_meta = manifest["series"][modality_key]
        series_uid = str(series_meta["seriesInstanceUID"])
        expected_by_sop = {str(inst["sopInstanceUID"]): str(inst["relativePath"]) for inst in series_meta["instances"]}
        url = f"{api_base}/getImage?SeriesInstanceUID={urllib.parse.quote(series_uid)}"
        zip_bytes = _download_bytes(url, timeout=timeout)
        written = _extract_series_zip(zip_bytes, out_dir, expected_by_sop, modality_key)
        fetched_counts[modality_key] = len(written)

    return {
        "schemaVersion": 1,
        "status": "fetched",
        "fixtureId": manifest.get("fixtureId"),
        "manifestVersion": manifest.get("manifestVersion"),
        "patientId": manifest.get("case", {}).get("patientId"),
        "fetchedCounts": fetched_counts,
        "totalFetchedFiles": sum(fetched_counts.values()),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch locked TCIA CRLM CT + BINARY SEG files into an empty directory per manifest.json."
    )
    parser.add_argument("--out", required=True, type=pathlib.Path, help="Empty target output directory.")
    parser.add_argument("--manifest", type=pathlib.Path, default=DEFAULT_MANIFEST, help="Path to manifest.json.")
    parser.add_argument("--policy", type=pathlib.Path, default=DEFAULT_POLICY, help="Path to blind-eval-policy.json.")
    parser.add_argument("--verify", action="store_true", help="Run full manifest verification after fetching.")
    parser.add_argument("--report", type=pathlib.Path, default=None, help="Optional path to write JSON report.")
    parser.add_argument("--force", action="store_true", help="Allow writing into a non-empty output directory.")
    parser.add_argument("--timeout", type=int, default=300, help="HTTP download timeout in seconds per series.")
    args = parser.parse_args(argv)

    active_policy = args.policy if args.policy and args.policy.exists() else None
    result = fetch_fixture(
        out_dir=args.out,
        manifest_path=args.manifest,
        policy_path=active_policy,
        force=args.force,
        timeout=args.timeout,
    )
    if result.get("status") != "fetched":
        payload = json.dumps(result, indent=2, ensure_ascii=False)
        if args.report is not None:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(payload + "\n", encoding="utf-8")
        print(payload)
        return 2

    if args.verify:
        report = verify_directory(data_dir=args.out, manifest_path=args.manifest, policy_path=active_policy)
        payload = json.dumps(report, indent=2, ensure_ascii=False)
        if args.report is not None:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(payload + "\n", encoding="utf-8")
        print(payload)
        return 0 if report["status"] == "pass" else 1

    payload = json.dumps(result, indent=2, ensure_ascii=False)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(payload + "\n", encoding="utf-8")
    print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
