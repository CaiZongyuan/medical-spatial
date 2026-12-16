#!/usr/bin/env python3
"""Minimal Notebook / Python script quickstart for Medical Spatial Core (MS-58).

Runs in a clean Python environment with ONLY the base `medical-spatial` wheel
installed (zero VTK, zero SimpleITK, zero NumPy, zero SciPy).

Usage:
    python examples/python-notebook/quickstart.py \\
        --workspace-dir ./research-workspace \\
        --token <bearer-token> \\
        --project <project-id> \\
        --volume <vol-id>@1 \\
        --segmentation <seg-id>@1 \\
        --segment <segment-id>
"""

from __future__ import annotations

import argparse
import json
import sys

from medical_spatial import MedicalSpatialClient


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Connect a clean Python environment to Medical Spatial Core and query a pinned revision."
    )
    parser.add_argument("--workspace-dir", default=None, help="Local workspace directory containing .service/discovery.json")
    parser.add_argument("--url", default=None, help="Explicit Core service base URL (e.g. http://127.0.0.1:43100)")
    parser.add_argument("--token", required=True, help="Bearer authentication token")
    parser.add_argument("--workspace", default=None, help="Workspace ID (optional when discovered from workspace-dir)")
    parser.add_argument("--project", required=True, help="Authorized project ID")
    parser.add_argument("--volume", required=True, help="Pinned volume ref (<id>@<rev>)")
    parser.add_argument("--segmentation", required=True, help="Pinned segmentation ref (<id>@<rev>)")
    parser.add_argument("--segment", default=None, help="Optional single segmentId to measure")
    parser.add_argument("--slice-index", type=int, default=5, help="Zero-based axial slice index for observation")
    parser.add_argument("--idempotency-key", default="notebook-quickstart-vol-01", help="Stable idempotency key for spatial.volume")
    return parser.parse_args()


def main() -> int:
    args = parse_args()

    with MedicalSpatialClient.connect(
        workspace_dir=args.workspace_dir,
        base_url=args.url,
        token=args.token,
        workspace_id=args.workspace,
        project_id=args.project,
    ) as client:
        health = client.health()
        operations = client.list_operations()

        project = client.projects.open(args.project)
        catalog = project.inspect()
        vol_rev = project.artifacts.inspect(args.volume)
        seg_rev = project.artifacts.inspect(args.segmentation)

        slice_obs = project.observations.slice(
            args.volume,
            plane="axial",
            slice_index=args.slice_index,
            window_width=400,
            window_level=40,
        )
        slice_png = project.assets.read(slice_obs["image"]["assetId"])
        first_64 = project.assets.read(slice_obs["image"]["assetId"], range_start=0, range_end=63)

        vol_res = project.spatial.volume(
            args.segmentation,
            segment_id=args.segment,
            idempotency_key=args.idempotency_key,
        )
        assert isinstance(vol_res, dict)

        comments = project.comments.list()
        deliveries = project.comments.list_deliveries()

    loaded_heavy = [
        mod for mod in ("vtk", "vtkmodules", "SimpleITK", "numpy", "scipy") if mod in sys.modules
    ]
    summary = {
        "ok": True,
        "serviceStatus": health["data"]["status"],
        "protocolVersion": health["data"]["service"].get("protocolVersion"),
        "operationCount": len(operations),
        "projectId": catalog["projectId"],
        "volumeRef": vol_rev["artifactRef"],
        "segmentationRef": seg_rev["artifactRef"],
        "sliceObservation": {
            "widthPx": slice_obs["widthPx"],
            "heightPx": slice_obs["heightPx"],
            "imageSha256": slice_obs["image"]["sha256"],
            "sha256Verified": slice_png.sha256_verified,
            "rangeStatus": first_64.status,
            "rangeContentRange": first_64.content_range,
        },
        "volumeMeasurement": {
            "jobId": vol_res["jobId"],
            "algorithmId": vol_res["algorithmId"],
            "voxelVolumeMm3": vol_res["voxelVolumeMm3"],
            "segments": [
                {
                    "segmentId": seg["segmentId"],
                    "voxelCount": seg["voxelCount"],
                    "volumeMm3": seg["volumeMm3"],
                    "volumeMl": seg["volumeMl"],
                }
                for seg in vol_res["segments"]
            ],
        },
        "commentCount": comments["totalCount"],
        "deliveryCount": deliveries["totalCount"],
        "loadedHeavyModules": loaded_heavy,
    }
    print(json.dumps(summary, indent=2))
    return 0 if not loaded_heavy else 1


if __name__ == "__main__":
    raise SystemExit(main())
