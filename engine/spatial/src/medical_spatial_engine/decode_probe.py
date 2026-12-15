"""Public CLI entrypoint for DICOM CT + multi-frame BINARY SEG pairing probe."""

from __future__ import annotations

import argparse
import json
import pathlib
import sys
from typing import Any

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_json,
    _resolve_authorized_path,
    decode_ct_and_binary_seg,
)


def _load_sample_voxels(path: pathlib.Path) -> list[dict[str, Any]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "Failed to read or parse --landmarks JSON file.",
            details={"errorType": type(exc).__name__},
        ) from exc

    if isinstance(raw, dict) and isinstance(raw.get("landmarks"), list):
        items = raw["landmarks"]
    elif isinstance(raw, list):
        items = raw
    else:
        raise DicomDecodeError(
            "INVALID_ARGUMENT",
            "Landmarks JSON must be a list of {id, voxelXYZ} objects or a manifest containing a landmarks list.",
        )

    samples: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict) or "id" not in item or "voxelXYZ" not in item:
            raise DicomDecodeError(
                "INVALID_ARGUMENT",
                "Each landmark entry must contain 'id' and 'voxelXYZ'.",
            )
        samples.append({"id": item["id"], "voxelXYZ": item["voxelXYZ"]})
    return samples


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m medical_spatial_engine.decode_probe",
        description="Decode and validate a CT DICOM directory paired with a multi-frame BINARY DICOM SEG.",
    )
    parser.add_argument(
        "--ct-dir",
        required=True,
        type=pathlib.Path,
        help="Directory containing single-frame CT DICOM files (arbitrary filenames/order).",
    )
    parser.add_argument(
        "--seg-file",
        required=True,
        type=pathlib.Path,
        help="Path to multi-frame BINARY DICOM SEG file.",
    )
    parser.add_argument(
        "--out-dir",
        default=None,
        type=pathlib.Path,
        help="Optional output directory to persist contiguous CT .bin, per-segment .u8.bin masks, and manifests.",
    )
    parser.add_argument(
        "--report",
        default=None,
        type=pathlib.Path,
        help="Optional file path to write the JSON pairing probe report.",
    )
    parser.add_argument(
        "--landmarks",
        default=None,
        type=pathlib.Path,
        help="Optional JSON file (manifest or list of {id, voxelXYZ}) for HU & segment membership sampling.",
    )
    parser.add_argument(
        "--allowed-root",
        default=None,
        type=pathlib.Path,
        help="Optional authorized root directory boundary for input/output path containment.",
    )
    args = parser.parse_args(argv)

    resolved_report: pathlib.Path | None = None
    try:
        if args.report is not None:
            resolved_report = _resolve_authorized_path(
                args.report,
                allowed_root=args.allowed_root,
                label="report",
            )
        sample_voxels = None
        if args.landmarks is not None:
            resolved_landmarks = _resolve_authorized_path(
                args.landmarks,
                allowed_root=args.allowed_root,
                label="landmarks",
            )
            sample_voxels = _load_sample_voxels(resolved_landmarks)
        result = decode_ct_and_binary_seg(
            ct_dir=args.ct_dir,
            seg_file=args.seg_file,
            out_dir=args.out_dir,
            allowed_root=args.allowed_root,
            sample_voxels=sample_voxels,
        )
    except DicomDecodeError as exc:
        err_payload: dict[str, Any] = {
            "ok": False,
            "operationId": "dicom.decodePair",
            "error": exc.to_error_dict(),
        }
        if resolved_report is not None:
            _atomic_write_json(resolved_report, err_payload)
        sys.stdout.write(json.dumps(err_payload, indent=2, ensure_ascii=False) + "\n")
        return 1
    except Exception:
        err_payload = {
            "ok": False,
            "operationId": "dicom.decodePair",
            "error": {
                "code": "WORKER_FAILED",
                "message": "Unexpected error while executing DICOM pairing probe.",
                "retryable": False,
            },
        }
        if resolved_report is not None:
            _atomic_write_json(resolved_report, err_payload)
        sys.stdout.write(json.dumps(err_payload, indent=2, ensure_ascii=False) + "\n")
        return 1

    if resolved_report is not None:
        _atomic_write_json(resolved_report, result)
    sys.stdout.write(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
