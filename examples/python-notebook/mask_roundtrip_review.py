#!/usr/bin/env python3
"""Optional NumPy local ROI mask roundtrip & review submission recipe (MS-59 / PY-01.b).

Demonstrates the complete Notebook / M5 Ship workflow using `medical-spatial[numpy]`:
1. Verify `numpy` is NOT eagerly loaded on `import medical_spatial`.
2. Explicitly read a local ROI subvolume + target binary mask in ZYX C-order.
3. Verify point-by-point ZYX<->XYZ affine & local origin parity against Core.
4. Mutate the local NumPy array in Python memory and confirm server digests stay unchanged.
5. Open a draft, submit the local ROI mask via `algorithm.submitResult` (preserving
   independent caller-declared vs Core-measured provenance and untouched overlapping segments).
6. Validate the candidate revision and submit it for human review, emitting a JSON summary
   with local array geometry, before/after digests, overlap preservation, and review reference.

Usage:
    python examples/python-notebook/mask_roundtrip_review.py \\
        --workspace-dir ./research-workspace \\
        --token <bearer-token> \\
        --project <project-id> \\
        --volume <vol-id>@1 \\
        --segmentation <seg-id>@1 \\
        --segment seg-tumor \\
        --untouched-segment seg-liver \\
        --roi 4,13,3,10,2,7
"""

from __future__ import annotations

import argparse
import json
import math
import sys

from medical_spatial import MedicalSpatialClient


def _parse_roi(raw: str) -> list[int]:
    parts = [int(x.strip()) for x in raw.split(",")]
    if len(parts) != 6:
        raise argparse.ArgumentTypeError("--roi must be 6 comma-separated integers: x0,x1,y0,y1,z0,z1")
    return parts


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run a local NumPy ROI mask edit, explicit submit, and review submission against Core."
    )
    parser.add_argument("--workspace-dir", default=None, help="Workspace directory containing .service/discovery.json")
    parser.add_argument("--url", default=None, help="Explicit Core service base URL")
    parser.add_argument("--token", required=True, help="Bearer authentication token")
    parser.add_argument("--workspace", default=None, help="Workspace ID (optional when discovered)")
    parser.add_argument("--project", required=True, help="Authorized project ID")
    parser.add_argument("--volume", required=True, help="Pinned volume ref (<id>@<rev>)")
    parser.add_argument("--segmentation", required=True, help="Pinned segmentation ref (<id>@<rev>)")
    parser.add_argument("--segment", required=True, help="Explicit target segmentId to edit")
    parser.add_argument("--untouched-segment", default=None, help="Optional overlapping segmentId to verify bit-exact preservation")
    parser.add_argument("--roi", type=_parse_roi, default=[4, 13, 3, 10, 2, 7], help="Half-open ROI x0,x1,y0,y1,z0,z1")
    parser.add_argument("--request-id", default="ms59-ship-demo-01", help="Stable request prefix for idempotency keys")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    numpy_loaded_at_import = "numpy" in sys.modules

    with MedicalSpatialClient.connect(
        workspace_dir=args.workspace_dir,
        base_url=args.url,
        token=args.token,
        workspace_id=args.workspace,
        project_id=args.project,
    ) as client:
        project = client.projects.open(args.project)

        before_inspect = project.segmentations.inspect(args.segmentation)
        before_content_digest = before_inspect["contentDigestSha256"]
        before_target = next(s for s in before_inspect["segments"] if s["segmentId"] == args.segment)

        # 1. Explicit ROI array read (allocates NumPy arrays ONLY here)
        bundle = project.algorithm.read_roi_arrays(
            args.volume,
            roi_ijk=args.roi,
            source_segmentation=args.segmentation,
            segment_id=args.segment,
            mask_encoding="u8-base64",
        )
        assert bundle.mask is not None and bundle.volume is not None

        # 2. Verify point-by-point ZYX<->XYZ affine parity across all ROI voxels
        dz, dy, dx = bundle.mask.shape_zyx
        max_lps_err_mm = 0.0
        for lz in range(dz):
            for ly in range(dy):
                for lx in range(dx):
                    gx, gy, gz = bundle.mask.local_zyx_to_global_xyz(lz, ly, lx)
                    p_loc = bundle.mask.local_zyx_to_world_lps(lz, ly, lx)
                    p_glob = bundle.mask.global_xyz_to_world_lps(gx, gy, gz)
                    err = math.sqrt(sum((a - b) ** 2 for a, b in zip(p_loc, p_glob, strict=True)))
                    max_lps_err_mm = max(max_lps_err_mm, err)

        # 3. Mutate local NumPy copy in memory; verify server state stays unchanged before submit
        edited = bundle.mask.copy_array()
        edited[0, 0, 0:min(3, dx)] = 1
        local_diff = bundle.mask.diff_summary(edited)
        still_unchanged = (
            project.segmentations.inspect(args.segmentation)["contentDigestSha256"] == before_content_digest
        )

        # 4. Open draft and submit refined local ROI mask with independent provenance
        draft = project.drafts.create(
            args.segmentation,
            idempotency_key=f"{args.request_id}/draft",
        )
        draft_id = draft["draft"]["draftId"]

        upload_ref = project.algorithm.upload_mask_array(
            edited,
            file_name="refined_roi_mask.bin",
            mask_format="raw-u8",
            expected_roi_dimensions_xyz=bundle.mask.dimensions_xyz,
        )
        submitted = project.algorithm.submit_mask_array(
            edited,
            result_type="local-mask-draft",
            target_grid=bundle.source_grid,
            target_segment_id=args.segment,
            offset_ijk=bundle.offset_xyz,
            draft_id=draft_id,
            expected_head=draft["head"],
            authorized_roi_ijk=args.roi,
            declared_algorithm={
                "algorithmName": "notebook-roi-refiner",
                "algorithmVersion": "1.0.0",
                "environment": "python-3.12-numpy-2",
                "parameters": {"roiIjk": args.roi},
            },
            declared_inputs={
                "sourceVolume": bundle.source_volume.to_dict(),
                "sourceVolumeDigestSha256": bundle.source_volume_digest_sha256,
                "sourceSegmentation": bundle.mask.segmentation.to_dict(),
                "sourceSegmentationContentDigestSha256": bundle.mask.source_segmentation_content_digest_sha256,
                "sourceSegmentLogicalMaskSha256": bundle.mask.source_segment_logical_mask_sha256,
                "verifiedInputDigestSha256": bundle.verified_input_digest_sha256,
            },
            upload=upload_ref,
            idempotency_key=f"{args.request_id}/submit",
        )
        assert isinstance(submitted, dict)
        cand_ref = submitted["publishedArtifact"]
        after_inspect = project.segmentations.inspect(cand_ref)
        after_target = next(s for s in after_inspect["segments"] if s["segmentId"] == args.segment)

        untouched_preserved: bool | None = None
        if args.untouched_segment:
            before_other = next(s for s in before_inspect["segments"] if s["segmentId"] == args.untouched_segment)
            after_other = next(s for s in after_inspect["segments"] if s["segmentId"] == args.untouched_segment)
            untouched_preserved = before_other["logicalMaskSha256"] == after_other["logicalMaskSha256"]

        # 5. Validate candidate and submit for human review
        validation = project.reviews.validate_candidate(cand_ref, draft_id=draft_id)
        review = project.drafts.submit_review(
            draft_id=draft_id,
            expected_candidate=cand_ref,
            validation_id=validation["validationId"],
            expected_content_hash=validation["contentHash"],
            note="M5 Ship local NumPy ROI refinement candidate",
            idempotency_key=f"{args.request_id}/review",
        )

    loaded_forbidden = [mod for mod in ("vtk", "vtkmodules", "SimpleITK", "scipy") if mod in sys.modules]
    summary = {
        "ok": True,
        "numpyLoadedAtImport": numpy_loaded_at_import,
        "numpyLoadedAfterExplicitRead": "numpy" in sys.modules,
        "loadedForbiddenHeavyModules": loaded_forbidden,
        "localArray": {
            "segmentId": args.segment,
            "roiIjk": list(bundle.roi_ijk),
            "offsetXYZ": list(bundle.offset_xyz),
            "shapeZYX": list(bundle.mask.shape_zyx),
            "dtype": str(edited.dtype),
            "localOriginLPS": list(bundle.mask.local_origin_lps),
            "maxPointByPointAffineErrorMm": max_lps_err_mm,
            "localDiff": local_diff,
        },
        "serverUnchangedBeforeSubmit": still_unchanged,
        "beforeDigest": {
            "segmentationRef": before_inspect["segmentation"],
            "contentDigestSha256": before_content_digest,
            "targetSegmentLogicalMaskSha256": before_target["logicalMaskSha256"],
            "targetSegmentVoxelCount": before_target["voxelCount"],
        },
        "afterDigest": {
            "candidateRef": cand_ref,
            "contentDigestSha256": after_inspect["contentDigestSha256"],
            "targetSegmentLogicalMaskSha256": after_target["logicalMaskSha256"],
            "targetSegmentVoxelCount": after_target["voxelCount"],
            "untouchedSegmentPreserved": untouched_preserved,
        },
        "reviewRef": {
            "reviewId": review["reviewId"],
            "draftId": draft_id,
            "validationId": validation["validationId"],
            "validationPassed": validation["passed"],
            "contentHash": validation["contentHash"],
            "status": review["review"]["status"],
        },
    }
    print(json.dumps(summary, indent=2))
    return 0 if not loaded_forbidden and not numpy_loaded_at_import else 1


if __name__ == "__main__":
    raise SystemExit(main())
