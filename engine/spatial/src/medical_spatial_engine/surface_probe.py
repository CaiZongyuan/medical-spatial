"""Public CLI entrypoint for VTK Flying Edges 3D surface reconstruction."""

from __future__ import annotations

import argparse
import json
import pathlib
import sys
from typing import Any

from .dicom_decode import _atomic_write_json
from .surface import (
    SurfaceReconstructionError,
    _resolve_path,
    reconstruct_surface_from_decoded_dir,
    reconstruct_surface_from_mask_file,
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m medical_spatial_engine.surface_probe",
        description="Reconstruct patient-LPS 3D surfaces from binary uint8 masks via VTK Flying Edges 3D.",
    )
    parser.add_argument(
        "--decoded-dir",
        default=None,
        type=pathlib.Path,
        help="Decoded M0 directory containing ct-manifest.json, seg-manifest.json, and masks/.",
    )
    parser.add_argument(
        "--segment-numbers",
        default=None,
        type=str,
        help="Comma-separated segment numbers to reconstruct from --decoded-dir (e.g. '1,5').",
    )
    parser.add_argument(
        "--mask-file",
        default=None,
        type=pathlib.Path,
        help="Direct raw ZYX uint8 binary mask file (requires --grid-json).",
    )
    parser.add_argument(
        "--grid-json",
        default=None,
        type=pathlib.Path,
        help="JSON file containing a RegularGrid (or ct-manifest with a 'grid' field).",
    )
    parser.add_argument(
        "--segment-number",
        default=1,
        type=int,
        help="Segment number for single-mask reconstruction (default: 1).",
    )
    parser.add_argument(
        "--segment-label",
        default=None,
        type=str,
        help="Segment label for direct --mask-file reconstruction.",
    )
    parser.add_argument(
        "--out-dir",
        required=True,
        type=pathlib.Path,
        help="Output directory for VTP, binary mesh buffers, and surface-manifest.json.",
    )
    parser.add_argument(
        "--report",
        default=None,
        type=pathlib.Path,
        help="Optional JSON report path.",
    )
    parser.add_argument(
        "--iso-value",
        default=0.5,
        type=float,
        help="Isosurface threshold on binary {0,1} mask (default: 0.5).",
    )
    parser.add_argument(
        "--pad-voxels",
        default=1,
        type=int,
        help="Background 0-padding on all 6 faces of cropped bounding box (default: 1).",
    )
    parser.add_argument(
        "--allowed-root",
        default=None,
        type=pathlib.Path,
        help="Optional authorized root directory boundary for path containment.",
    )
    args = parser.parse_args(argv)

    resolved_report: pathlib.Path | None = None
    try:
        if args.report is not None:
            resolved_report = _resolve_path(
                args.report,
                allowed_root=args.allowed_root,
                label="report",
            )
        resolved_out = _resolve_path(
            args.out_dir,
            allowed_root=args.allowed_root,
            label="outDir",
        )

        if args.decoded_dir is not None:
            if args.segment_numbers is not None:
                raw_nums = [s.strip() for s in args.segment_numbers.split(",") if s.strip()]
                if not raw_nums:
                    raise SurfaceReconstructionError(
                        "INVALID_ARGUMENT",
                        "--segment-numbers must list at least one positive integer.",
                    )
                try:
                    seg_nums = [int(n) for n in raw_nums]
                except ValueError as exc:
                    raise SurfaceReconstructionError(
                        "INVALID_ARGUMENT",
                        "--segment-numbers must be comma-separated integers.",
                    ) from exc

                results: list[dict[str, Any]] = []
                for sn in seg_nums:
                    seg_out = resolved_out / f"segment_{sn}"
                    res = reconstruct_surface_from_decoded_dir(
                        decoded_dir=args.decoded_dir,
                        segment_number=sn,
                        out_dir=seg_out,
                        allowed_root=args.allowed_root,
                        iso_value=args.iso_value,
                        pad_background_voxels=args.pad_voxels,
                    )
                    results.append(res)

                summary: dict[str, Any] = {
                    "schemaVersion": 1,
                    "status": "ok",
                    "algorithm": "vtkFlyingEdges3D",
                    "surfaces": [
                        {
                            "segmentNumber": r["segmentNumber"],
                            "segmentLabel": r["segmentLabel"],
                            "relativeDir": f"segment_{r['segmentNumber']}",
                            "manifestRelativePath": f"segment_{r['segmentNumber']}/surface-manifest.json",
                            "vertexCount": r["vertexCount"],
                            "triangleCount": r["triangleCount"],
                            "degenerateTriangleCount": r["degenerateTriangleCount"],
                            "boundsLPS": r["boundsLPS"],
                            "maskVoxelCount": r["maskVoxelCount"],
                            "maskVolumeMm3": r["maskVolumeMm3"],
                            "surfaceEnclosedVolumeMm3": r["surfaceEnclosedVolumeMm3"],
                            "surfaceSha256": r["surfaceSha256"],
                        }
                        for r in results
                    ],
                }
                _atomic_write_json(resolved_out / "surfaces-index.json", summary)
                output_payload: dict[str, Any] = {
                    **summary,
                    "results": results,
                }
            else:
                output_payload = reconstruct_surface_from_decoded_dir(
                    decoded_dir=args.decoded_dir,
                    segment_number=args.segment_number,
                    out_dir=resolved_out,
                    allowed_root=args.allowed_root,
                    iso_value=args.iso_value,
                    pad_background_voxels=args.pad_voxels,
                )
        elif args.mask_file is not None and args.grid_json is not None:
            resolved_grid_json = _resolve_path(
                args.grid_json,
                allowed_root=args.allowed_root,
                label="gridJson",
            )
            try:
                raw_grid = json.loads(resolved_grid_json.read_text(encoding="utf-8"))
            except Exception as exc:
                raise SurfaceReconstructionError(
                    "INVALID_ARGUMENT",
                    "Failed to read or parse --grid-json.",
                    details={"errorType": type(exc).__name__},
                ) from exc
            grid_obj = raw_grid["grid"] if isinstance(raw_grid, dict) and "grid" in raw_grid else raw_grid
            output_payload = reconstruct_surface_from_mask_file(
                mask_path=args.mask_file,
                grid=grid_obj,
                segment_number=args.segment_number,
                segment_label=args.segment_label or f"Segment_{args.segment_number}",
                out_dir=resolved_out,
                allowed_root=args.allowed_root,
                iso_value=args.iso_value,
                pad_background_voxels=args.pad_voxels,
            )
        else:
            raise SurfaceReconstructionError(
                "INVALID_ARGUMENT",
                "Provide either --decoded-dir or (--mask-file and --grid-json).",
            )
    except SurfaceReconstructionError as exc:
        err_payload: dict[str, Any] = {
            "ok": False,
            "operationId": "spatial.reconstructSurface",
            "error": exc.to_error_dict(),
        }
        if resolved_report is not None:
            _atomic_write_json(resolved_report, err_payload)
        sys.stdout.write(json.dumps(err_payload, indent=2, ensure_ascii=False) + "\n")
        return 1
    except Exception:
        err_payload = {
            "ok": False,
            "operationId": "spatial.reconstructSurface",
            "error": {
                "code": "WORKER_FAILED",
                "message": "Unexpected error while executing surface reconstruction probe.",
                "retryable": False,
            },
        }
        if resolved_report is not None:
            _atomic_write_json(resolved_report, err_payload)
        sys.stdout.write(json.dumps(err_payload, indent=2, ensure_ascii=False) + "\n")
        return 1

    if resolved_report is not None:
        _atomic_write_json(resolved_report, output_payload)
    sys.stdout.write(json.dumps(output_payload, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
