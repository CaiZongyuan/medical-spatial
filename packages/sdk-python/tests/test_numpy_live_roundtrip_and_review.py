from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from medical_spatial import (
    ConflictError,
    MedicalSpatialClient,
    PermissionDeniedError,
    ValidationError,
    contains_local_filesystem_path,
    has_numpy,
    require_numpy,
)

pytestmark = pytest.mark.skipif(
    not has_numpy(),
    reason="Optional [numpy] extra not installed; live NumPy roundtrip tests require medical-spatial[numpy].",
)

TESTS_DIR = Path(__file__).resolve().parent
SDK_DIR = TESTS_DIR.parent
REPO_ROOT = SDK_DIR.parent.parent
LIVE_OBLIQUE_SCRIPT = TESTS_DIR / "helpers" / "live_oblique_server.mjs"
TS_ROUNDTRIP_VERIFY_SCRIPT = TESTS_DIR / "helpers" / "ts_sdk_roundtrip_verify.mjs"
CLI_DIST = REPO_ROOT / "packages" / "cli" / "dist" / "index.js"
SERVER_DIST = REPO_ROOT / "apps" / "server" / "dist" / "service-manager.js"


def _clean_local_env() -> dict[str, str]:
    env = dict(os.environ)
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(key, None)
    return env


def _run_cli(args: list[str], *, env_extra: dict[str, str] | None = None) -> tuple[int, str, str]:
    env = _clean_local_env()
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run(
        ["node", str(CLI_DIST), *args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def _run_ts_verify(cfg: dict[str, Any]) -> dict[str, Any]:
    proc = subprocess.run(
        ["node", str(TS_ROUNDTRIP_VERIFY_SCRIPT), json.dumps(cfg)],
        cwd=str(REPO_ROOT),
        env=_clean_local_env(),
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, f"TS roundtrip verify failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    return json.loads(proc.stdout.strip())


def _has_leaked_local_path(value: Any) -> bool:
    if isinstance(value, str):
        return contains_local_filesystem_path(value)
    if isinstance(value, list):
        return any(_has_leaked_local_path(item) for item in value)
    if isinstance(value, dict):
        return any(_has_leaked_local_path(v) for v in value.values())
    return False


class ObliqueServerHandle:
    def __init__(self, proc: subprocess.Popen[str], info: dict[str, Any]) -> None:
        self.proc = proc
        self.info = info


@pytest.fixture(scope="module")
def oblique_server() -> Any:
    if not SERVER_DIST.is_file() or not CLI_DIST.is_file():
        pytest.skip("Built workspace artifacts (apps/server/dist, packages/cli/dist) are required for live tests.")

    proc = subprocess.Popen(
        ["node", str(LIVE_OBLIQUE_SCRIPT)],
        cwd=str(REPO_ROOT),
        env=_clean_local_env(),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    assert proc.stdout is not None
    ready_line = proc.stdout.readline()
    if not ready_line:
        stderr_out = proc.stderr.read() if proc.stderr else ""
        proc.kill()
        raise RuntimeError(f"Live oblique server failed to start:\n{stderr_out}")

    info = json.loads(ready_line)
    assert info.get("ready") is True
    handle = ObliqueServerHandle(proc, info)
    try:
        yield handle
    finally:
        try:
            assert proc.stdin is not None
            proc.stdin.write(json.dumps({"cmd": "SHUTDOWN"}) + "\n")
            proc.stdin.flush()
            proc.stdout.readline()
        except Exception:
            pass
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def test_live_oblique_anisotropic_affine_multi_object_rule_and_zero_mutation_before_submit(
    oblique_server: ObliqueServerHandle,
) -> None:
    """
    AC1 & AC2:
    - Multi-object segmentation requires explicit segment_id (never guesses segment 0).
    - Live anisotropic asymmetric oblique rotated grid (18x15x11, 0.6x0.9x2.25 mm)
      verified point-by-point across ALL 315 voxels of asymmetric ROI [4,13,3,10,2,7].
    - Mutating local NumPy array in Python memory leaves server revision & digests 100% unchanged.
    """
    np = require_numpy("live oblique test")
    info = oblique_server.info
    vol_ref = f"{info['volumeRef']['id']}@{info['volumeRef']['revision']}"
    seg_ref = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"
    roi_ijk = [4, 13, 3, 10, 2, 7]  # dx=9, dy=7, dz=5 (asymmetric!)

    with MedicalSpatialClient.connect(
        workspace_dir=info["workspaceDir"],
        token=info["token"],
    ) as client:
        project = client.projects.open(info["projectId"])

        # Multi-object explicit segment_id rule
        with pytest.raises(ValidationError) as missing_seg:
            project.segmentations.read_mask_array(seg_ref, roi_ijk=roi_ijk)
        assert missing_seg.value.code == "INVALID_ARGUMENT"
        assert missing_seg.value.details is not None
        assert missing_seg.value.details["reason"] == "EXPLICIT_SEGMENT_REQUIRED"

        before_inspect = project.segmentations.inspect(seg_ref)
        before_content_digest = before_inspect["contentDigestSha256"]
        before_logical_digest = before_inspect["segmentationLogicalDigestSha256"]
        before_tumor = next(s for s in before_inspect["segments"] if s["segmentId"] == "seg-tumor")
        assert before_tumor["voxelCount"] == 132

        # Read ROI via segmentation.readMask AND algorithm.readRoiInput (both u8 & packed-lsb)
        mask_roi_u8 = project.segmentations.read_mask_array(
            seg_ref,
            segment_id="seg-tumor",
            roi_ijk=roi_ijk,
            encoding="u8-base64",
        )
        mask_roi_packed = project.segmentations.read_mask_array(
            seg_ref,
            segment_id="seg-tumor",
            roi_ijk=roi_ijk,
            encoding="packed-lsb",
        )
        alg_bundle = project.algorithm.read_roi_arrays(
            vol_ref,
            roi_ijk=roi_ijk,
            source_segmentation=seg_ref,
            segment_id="seg-tumor",
            mask_encoding="u8-base64",
        )

        assert mask_roi_u8.shape_zyx == (5, 7, 9)
        assert mask_roi_u8.array.shape == (5, 7, 9)
        assert mask_roi_u8.array.dtype == np.uint8
        assert mask_roi_u8.offset_xyz == (4, 3, 2)
        assert mask_roi_u8.roi_ijk == (4, 13, 3, 10, 2, 7)
        assert np.array_equal(mask_roi_u8.array, mask_roi_packed.array)
        assert alg_bundle.mask is not None and alg_bundle.volume is not None
        assert np.array_equal(mask_roi_u8.array, alg_bundle.mask.array)
        assert mask_roi_u8.before_packed_sha256 == mask_roi_packed.before_packed_sha256
        assert mask_roi_u8.before_packed_sha256 == alg_bundle.mask.before_packed_sha256

        # Verify local affine & origin match Core's oblique rotated 4x4 matrix to < 1e-12 mm
        for a, b in zip(mask_roi_u8.local_voxel_to_world, alg_bundle.mask.local_voxel_to_world, strict=True):
            assert abs(a - b) < 1e-12

        # Point-by-point verification across EVERY voxel (all 315 corners + interior!)
        max_lps_err = 0.0
        for lz in range(5):
            for ly in range(7):
                for lx in range(9):
                    gx, gy, gz = mask_roi_u8.local_zyx_to_global_xyz(lz, ly, lx)
                    assert (gx, gy, gz) == (4 + lx, 3 + ly, 2 + lz)
                    # Verify synthetic oblique CT HU value matches exact global (gx, gy, gz)
                    expected_hu = -500 + gx + 20 * gy + 300 * gz
                    assert int(alg_bundle.volume.array[lz, ly, lx]) == expected_hu
                    # Verify oblique LPS world coordinate parity to < 1e-12 mm
                    p_loc = mask_roi_u8.local_zyx_to_world_lps(lz, ly, lx)
                    p_glob = mask_roi_u8.global_xyz_to_world_lps(gx, gy, gz)
                    err_mm = math.sqrt(sum((u - v) ** 2 for u, v in zip(p_loc, p_glob, strict=True)))
                    max_lps_err = max(max_lps_err, err_mm)
                    assert err_mm < 1e-12
        assert max_lps_err < 1e-12

        # Mutate local NumPy array in Python memory -> server state MUST remain 100% unchanged!
        mask_roi_u8.array[0, 0, 0] = 1
        mask_roi_u8.array[2, 2, 2] = 0
        local_diff = mask_roi_u8.diff_summary()
        assert local_diff["addedVoxels"] == 1
        assert local_diff["removedVoxels"] == 1

        after_local_inspect = project.segmentations.inspect(seg_ref)
        assert after_local_inspect["contentDigestSha256"] == before_content_digest
        assert after_local_inspect["segmentationLogicalDigestSha256"] == before_logical_digest
        after_local_tumor = next(s for s in after_local_inspect["segments"] if s["segmentId"] == "seg-tumor")
        assert after_local_tumor["logicalMaskSha256"] == before_tumor["logicalMaskSha256"]
        assert after_local_tumor["voxelCount"] == 132

        # Verify zero heavy non-numpy modules (vtk, SimpleITK, scipy) loaded in SDK process
        forbidden = [m for m in ("vtk", "vtkmodules", "SimpleITK", "scipy") if m in sys.modules]
        assert forbidden == []


def test_live_patch_roundtrip_overlap_preservation_and_idempotent_retries(
    oblique_server: ObliqueServerHandle,
) -> None:
    """
    AC2 & AC3:
    - Open draft (with idempotent retry -> replayed=True, no duplicate draft)
    - Mutate local NumPy ROI & write back via `segmentations.apply_mask_array` (`segmentation.applyPatch`)
    - Retry apply with SAME idempotency_key -> replayed=True, exact same receipt & head
    - Untouched overlapping `seg-liver` preserved bit-for-bit (`XOR == 0`)
    - Validate candidate & submit review (with idempotent retry -> replayed=True, no duplicate review)
    """
    np = require_numpy("patch roundtrip test")
    info = oblique_server.info
    seg_ref = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"
    roi_ijk = [4, 13, 3, 10, 2, 7]

    with MedicalSpatialClient.connect(
        workspace_dir=info["workspaceDir"],
        token=info["token"],
    ) as client:
        project = client.projects.open(info["projectId"])

        # Snapshot full untouched seg-liver mask BEFORE any edit
        liver_before = project.segmentations.read_mask_array(
            seg_ref,
            segment_id="seg-liver",
            encoding="u8-base64",
        )
        base_inspect = project.segmentations.inspect(seg_ref)
        liver_before_sha = next(s for s in base_inspect["segments"] if s["segmentId"] == "seg-liver")["logicalMaskSha256"]

        # 1. Create draft + idempotent retry
        draft_key = "ms59-patch-draft-idem-01"
        draft1 = project.drafts.create(seg_ref, idempotency_key=draft_key)
        assert draft1["replayed"] is False
        draft_id = draft1["draft"]["draftId"]

        draft2 = project.drafts.create(seg_ref, idempotency_key=draft_key)
        assert draft2["replayed"] is True
        assert draft2["draft"]["draftId"] == draft_id
        assert draft2["receipt"]["operationId"] == draft1["receipt"]["operationId"]
        assert draft2["receipt"]["inputHash"] == draft1["receipt"]["inputHash"]
        assert draft2["receipt"]["idempotencyKey"] == draft_key

        # 2. Read ROI of seg-tumor, mutate inside ROI (both overlapping liver and removing tumor voxels)
        tumor_roi = project.segmentations.read_mask_array(
            draft1["head"],
            segment_id="seg-tumor",
            roi_ijk=roi_ijk,
            encoding="u8-base64",
        )
        # Add 4 voxels at (lz=0, ly=0, lx=0..3) -> global (x=4..7, y=3, z=2) which are INSIDE seg-liver!
        # Remove 3 voxels at (lz=1, ly=1, lx=1..3) -> global (x=5..7, y=4, z=3) which were inside seg-tumor & seg-liver!
        tumor_roi.array[0, 0, 0:4] = 1
        tumor_roi.array[1, 1, 1:4] = 0
        expected_diff = tumor_roi.diff_summary()
        assert expected_diff["addedVoxels"] == 4
        assert expected_diff["removedVoxels"] == 3

        # 3. Apply patch + idempotent retry
        patch_key = "ms59-patch-apply-idem-01"
        applied1 = project.segmentations.apply_mask_array(
            draft_id=draft_id,
            expected_head=draft1["head"],
            roi=tumor_roi,
            expected_grid=tumor_roi.source_grid,
            roi_ijk=roi_ijk,
            idempotency_key=patch_key,
        )
        assert applied1["replayed"] is False
        assert applied1["changed"] is True
        cand_head = applied1["head"]
        assert cand_head["revision"] > draft1["head"]["revision"]

        applied2 = project.segmentations.apply_mask_array(
            draft_id=draft_id,
            expected_head=draft1["head"],
            roi=tumor_roi,
            expected_grid=tumor_roi.source_grid,
            roi_ijk=roi_ijk,
            idempotency_key=patch_key,
        )
        assert applied2["replayed"] is True
        assert applied2["head"] == cand_head
        assert applied2["receipt"]["operationId"] == applied1["receipt"]["operationId"]
        assert applied2["receipt"]["inputHash"] == applied1["receipt"]["inputHash"]

        # 4. Verify untouched seg-liver is bit-for-bit identical (XOR == 0) and overlap updated accurately!
        liver_after = project.segmentations.read_mask_array(
            cand_head,
            segment_id="seg-liver",
            encoding="u8-base64",
        )
        assert int(np.count_nonzero(np.bitwise_xor(liver_before.array, liver_after.array))) == 0
        cand_inspect = project.segmentations.inspect(cand_head)
        liver_after_seg = next(s for s in cand_inspect["segments"] if s["segmentId"] == "seg-liver")
        tumor_after_seg = next(s for s in cand_inspect["segments"] if s["segmentId"] == "seg-tumor")
        assert liver_after_seg["logicalMaskSha256"] == liver_before_sha
        assert liver_after_seg["voxelCount"] == 756
        assert tumor_after_seg["voxelCount"] == 132 + 4 - 3  # 133

        # Overlap between liver and tumor should now be 120 + 4 - 3 = 121 voxels!
        ov = next(
            o for o in cand_inspect["overlapSummary"]
            if set(o["segmentIds"]) == {"seg-liver", "seg-tumor"}
        )
        assert ov["overlapVoxelCount"] == 121

        # 5. Validate candidate & submit review + idempotent retry
        validation = project.reviews.validate_candidate(cand_head, draft_id=draft_id)
        assert validation["passed"] is True

        review_key = "ms59-patch-review-idem-01"
        rev1 = project.drafts.submit_review(
            draft_id=draft_id,
            expected_candidate=cand_head,
            validation_id=validation["validationId"],
            expected_content_hash=validation["contentHash"],
            note="MS-59 local NumPy patch roundtrip candidate",
            idempotency_key=review_key,
        )
        assert rev1["replayed"] is False
        review_id = rev1["reviewId"]

        rev2 = project.drafts.submit_review(
            draft_id=draft_id,
            expected_candidate=cand_head,
            validation_id=validation["validationId"],
            expected_content_hash=validation["contentHash"],
            note="MS-59 local NumPy patch roundtrip candidate",
            idempotency_key=review_key,
        )
        assert rev2["replayed"] is True
        assert rev2["reviewId"] == review_id
        assert rev2["receipt"]["operationId"] == rev1["receipt"]["operationId"]
        assert rev2["receipt"]["inputHash"] == rev1["receipt"]["inputHash"]

        # Verify no duplicate drafts or reviews created for this draft
        reviews_for_draft = project.reviews.list(draft_id=draft_id)
        assert reviews_for_draft["totalCount"] == 1
        assert not _has_leaked_local_path(rev1)


def test_live_algorithm_roundtrip_provenance_and_3way_voxel_parity(
    oblique_server: ObliqueServerHandle,
) -> None:
    """
    AC2, AC3, AC4:
    - External algorithm ROI workflow (`algorithm.read_roi_arrays` -> NumPy edit -> `algorithm.submit_mask_array`)
    - Independent provenance separation (`callerDeclared` vs `coreMeasured`)
    - Idempotent retry of `algorithm.submitResult` reusing staged upload ref -> `replayed=True`
    - Untouched overlapping `seg-liver` bit-for-bit identical (`XOR == 0`)
    - Exact 3-entrypoint per-voxel & review parity: Python SDK === TypeScript SDK === Medical CLI!
    """
    np = require_numpy("algorithm roundtrip test")
    info = oblique_server.info
    vol_ref = f"{info['volumeRef']['id']}@{info['volumeRef']['revision']}"
    seg_ref = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"
    roi_ijk = [4, 13, 3, 10, 2, 7]

    with MedicalSpatialClient.connect(
        workspace_dir=info["workspaceDir"],
        token=info["token"],
    ) as client:
        project = client.projects.open(info["projectId"])

        liver_before = project.segmentations.read_mask_array(seg_ref, segment_id="seg-liver", encoding="u8-base64")

        draft = project.drafts.create(seg_ref, idempotency_key="ms59-alg-draft-01")
        draft_id = draft["draft"]["draftId"]

        # Read ROI inputs & decode NumPy arrays
        bundle = project.algorithm.read_roi_arrays(
            vol_ref,
            roi_ijk=roi_ijk,
            source_segmentation=seg_ref,
            segment_id="seg-tumor",
            mask_encoding="u8-base64",
        )
        assert bundle.mask is not None and bundle.volume is not None

        # External NumPy computation: add 6 voxels inside liver overlap, remove 2 voxels inside tumor
        edited = bundle.mask.copy_array()
        edited[0, 0:2, 0:3] = 1  # +6 voxels at global x=4..6, y=3..4, z=2 (all inside seg-liver!)
        edited[1, 1, 1:3] = 0    # -2 voxels at global x=5..6, y=4, z=3 (was inside seg-tumor)

        declared_algorithm = {
            "algorithmName": "ms59-python-numpy-refiner",
            "algorithmVersion": "1.2.0",
            "environment": "python-3.12-numpy-2",
            "parameters": {"roiMode": "oblique-local", "addedCount": 6, "removedCount": 2},
            "description": "Local ROI binary tumor refinement via optional medical-spatial[numpy]",
        }
        declared_inputs = {
            "sourceVolume": bundle.source_volume.to_dict(),
            "sourceVolumeDigestSha256": bundle.source_volume_digest_sha256,
            "sourceSegmentation": bundle.mask.segmentation.to_dict(),
            "sourceSegmentationContentDigestSha256": bundle.mask.source_segmentation_content_digest_sha256,
            "sourceSegmentLogicalMaskSha256": bundle.mask.source_segment_logical_mask_sha256,
            "verifiedInputDigestSha256": bundle.verified_input_digest_sha256,
        }

        # Stage upload once so retries share the exact uploadSessionId & inputHash
        upload_ref = project.algorithm.upload_mask_array(
            edited,
            file_name="tumor_refined_roi.bin",
            mask_format="raw-u8",
            expected_roi_dimensions_xyz=bundle.mask.dimensions_xyz,
        )

        alg_key = "ms59-alg-submit-idem-01"
        sub1 = project.algorithm.submit_mask_array(
            edited,
            result_type="local-mask-draft",
            target_grid=bundle.source_grid,
            target_segment_id="seg-tumor",
            offset_ijk=bundle.offset_xyz,
            draft_id=draft_id,
            expected_head=draft["head"],
            authorized_roi_ijk=roi_ijk,
            declared_algorithm=declared_algorithm,
            declared_inputs=declared_inputs,
            upload=upload_ref,
            idempotency_key=alg_key,
        )
        assert isinstance(sub1, dict)
        assert sub1["replayed"] is False
        cand_ref = sub1["publishedArtifact"]
        cand_ref_str = f"{cand_ref['id']}@{cand_ref['revision']}"

        # Idempotent retry of algorithm.submitResult
        sub2 = project.algorithm.submit_mask_array(
            edited,
            result_type="local-mask-draft",
            target_grid=bundle.source_grid,
            target_segment_id="seg-tumor",
            offset_ijk=bundle.offset_xyz,
            draft_id=draft_id,
            expected_head=draft["head"],
            authorized_roi_ijk=roi_ijk,
            declared_algorithm=declared_algorithm,
            declared_inputs=declared_inputs,
            upload=upload_ref,
            idempotency_key=alg_key,
        )
        assert isinstance(sub2, dict)
        assert sub2["replayed"] is True
        assert sub2["jobId"] == sub1["jobId"]
        assert sub2["publishedArtifact"] == cand_ref
        assert sub2["receipt"]["operationId"] == sub1["receipt"]["operationId"]
        assert sub2["receipt"]["inputHash"] == sub1["receipt"]["inputHash"]

        # Verify independent provenance separation (callerDeclared vs coreMeasured)
        alg_inspect = project.algorithm.inspect_result(cand_ref)
        prov = alg_inspect["externalAlgorithmProvenance"]
        assert prov["callerDeclared"]["algorithmName"] == "ms59-python-numpy-refiner"
        assert prov["callerDeclared"]["algorithmVersion"] == "1.2.0"
        assert prov["callerDeclared"]["parameters"] == declared_algorithm["parameters"]
        assert len(prov["callerDeclared"]["parametersHash"]) == 64
        assert prov["coreMeasured"]["actorId"] == "notebook-researcher-ms59"
        assert prov["coreMeasured"]["measuredUploadSha256"] == upload_ref["expectedSha256"]
        assert prov["callerDeclared"]["declaredInputs"]["verifiedInputDigestSha256"] == bundle.verified_input_digest_sha256
        assert len(prov["coreMeasured"]["verifiedInputDigestSha256"]) == 64
        assert prov["coreMeasured"]["addedVoxelCount"] == 6
        assert prov["coreMeasured"]["removedVoxelCount"] == 2
        assert prov["coreMeasured"]["changedVoxelCount"] == 8
        assert prov["coreMeasured"]["outOfRoiChangedVoxelCount"] == 0
        assert prov["coreMeasured"]["executablePluginRejectedCheckPassed"] is True

        # Verify untouched seg-liver preserved bit-for-bit (XOR == 0)
        py_liver_after = project.segmentations.read_mask_array(cand_ref, segment_id="seg-liver", encoding="u8-base64")
        py_tumor_after = project.segmentations.read_mask_array(cand_ref, segment_id="seg-tumor", encoding="u8-base64")
        assert int(np.count_nonzero(np.bitwise_xor(liver_before.array, py_liver_after.array))) == 0

        # Verify edited ROI inside full tumor mask matches `edited` bit-for-bit!
        x0, x1, y0, y1, z0, z1 = roi_ijk
        assert np.array_equal(py_tumor_after.array[z0:z1, y0:y1, x0:x1], edited)

        # Validate & submit review
        val = project.reviews.validate_candidate(cand_ref, draft_id=draft_id)
        assert val["passed"] is True
        rev = project.drafts.submit_review(
            draft_id=draft_id,
            expected_candidate=cand_ref,
            validation_id=val["validationId"],
            expected_content_hash=val["contentHash"],
            note="MS-59 external algorithm NumPy refinement review",
            idempotency_key="ms59-alg-review-01",
        )
        review_id = rev["reviewId"]
        py_seg_inspect = project.segmentations.inspect(cand_ref)
        py_review_inspect = project.reviews.inspect(review_id)

        # --- Cross-Entrypoint Verification 2: TypeScript SDK (@medical-spatial/sdk) ---
        ts_out = _run_ts_verify(
            {
                "baseUrl": info["baseUrl"],
                "token": info["token"],
                "workspaceId": info["workspaceId"],
                "projectId": info["projectId"],
                "candidateRef": cand_ref,
                "reviewId": review_id,
                "inspectAlgorithmResult": True,
                "jobId": sub1["jobId"],
            }
        )
        assert ts_out["contentDigestSha256"] == py_seg_inspect["contentDigestSha256"]
        assert ts_out["segmentationLogicalDigestSha256"] == py_seg_inspect["segmentationLogicalDigestSha256"]
        assert ts_out["tumorFullMask"]["dataSha256"] == py_tumor_after.before_raw_u8_sha256
        assert ts_out["liverFullMask"]["dataSha256"] == py_liver_after.before_raw_u8_sha256
        assert base64.b64decode(ts_out["tumorFullMask"]["dataBase64"]) == py_tumor_after.array.tobytes(order="C")
        assert base64.b64decode(ts_out["liverFullMask"]["dataBase64"]) == py_liver_after.array.tobytes(order="C")
        assert ts_out["review"]["reviewId"] == review_id
        assert ts_out["review"]["contentHash"] == py_review_inspect["review"]["contentHash"]
        assert ts_out["algorithmResult"]["callerDeclared"]["algorithmName"] == "ms59-python-numpy-refiner"
        assert ts_out["algorithmResult"]["coreMeasured"]["changedVoxelCount"] == 8
        assert ts_out["job"]["jobId"] == sub1["jobId"]
        assert ts_out["job"]["status"] == "succeeded"

        # --- Cross-Entrypoint Verification 3: Medical CLI (`medical`) ---
        cli_env = {
            "MS_SERVICE_URL": info["baseUrl"],
            "MS_TOKEN": info["token"],
            "MS_WORKSPACE_ID": info["workspaceId"],
            "MS_PROJECT_ID": info["projectId"],
        }
        rc, out, err = _run_cli(["segmentation", "inspect", "--segmentation", cand_ref_str, "--json"], env_extra=cli_env)
        assert rc == 0, f"CLI segmentation inspect failed: {err}"
        cli_seg = json.loads(out)["data"]
        assert cli_seg["contentDigestSha256"] == py_seg_inspect["contentDigestSha256"]
        assert cli_seg["segmentationLogicalDigestSha256"] == py_seg_inspect["segmentationLogicalDigestSha256"]

        rc, out, err = _run_cli(
            [
                "segmentation",
                "read-mask",
                "--segmentation",
                cand_ref_str,
                "--segment",
                "seg-tumor",
                "--roi",
                "0,18,0,15,0,11",
                "--encoding",
                "u8-base64",
                "--json",
            ],
            env_extra=cli_env,
        )
        assert rc == 0, f"CLI read-mask tumor failed: {err}"
        cli_tumor_mask = json.loads(out)["data"]
        assert cli_tumor_mask["dataSha256"] == py_tumor_after.before_raw_u8_sha256
        assert base64.b64decode(cli_tumor_mask["dataBase64"]) == py_tumor_after.array.tobytes(order="C")

        rc, out, err = _run_cli(
            [
                "segmentation",
                "read-mask",
                "--segmentation",
                cand_ref_str,
                "--segment",
                "seg-liver",
                "--roi",
                "0,18,0,15,0,11",
                "--encoding",
                "u8-base64",
                "--json",
            ],
            env_extra=cli_env,
        )
        assert rc == 0, f"CLI read-mask liver failed: {err}"
        cli_liver_mask = json.loads(out)["data"]
        assert cli_liver_mask["dataSha256"] == py_liver_after.before_raw_u8_sha256
        assert base64.b64decode(cli_liver_mask["dataBase64"]) == py_liver_after.array.tobytes(order="C")

        rc, out, err = _run_cli(["review", "inspect", "--review", review_id, "--json"], env_extra=cli_env)
        assert rc == 0, f"CLI review inspect failed: {err}"
        cli_rev = json.loads(out)["data"]
        assert cli_rev["review"]["reviewId"] == review_id
        assert cli_rev["review"]["contentHash"] == py_review_inspect["review"]["contentHash"]
        assert cli_rev["review"]["summary"]["totalAddedVoxels"] == 6
        assert cli_rev["review"]["summary"]["totalRemovedVoxels"] == 2

        rc, out, err = _run_cli(["algorithm", "inspect-result", "--artifact", cand_ref_str, "--json"], env_extra=cli_env)
        assert rc == 0, f"CLI algorithm inspect-result failed: {err}"
        cli_alg = json.loads(out)["data"]
        assert cli_alg["externalAlgorithmProvenance"]["callerDeclared"]["algorithmName"] == "ms59-python-numpy-refiner"
        assert cli_alg["externalAlgorithmProvenance"]["coreMeasured"]["measuredUploadSha256"] == upload_ref["expectedSha256"]

        assert not _has_leaked_local_path(alg_inspect)
        assert not _has_leaked_local_path(py_review_inspect)


def test_live_all_four_negative_guards_never_advance_draft(
    oblique_server: ObliqueServerHandle,
) -> None:
    """
    AC3: Verify ALL 4 negative guards reject cleanly and NEVER advance the draft head:
    1. Stale expected_head (409 ConflictError)
    2. Wrong axis order / transposed shape (local AND server-side!)
    3. Wrong dtype / non-binary values (local AND server-side!)
    4. Out-of-ROI / out-of-bounds write (403 PermissionDeniedError & 400 ValidationError!)
    """
    np = require_numpy("negative guards test")
    info = oblique_server.info
    vol_ref = f"{info['volumeRef']['id']}@{info['volumeRef']['revision']}"
    seg_ref = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"
    roi_ijk = [4, 13, 3, 10, 2, 7]  # dx=9, dy=7, dz=5

    with MedicalSpatialClient.connect(
        workspace_dir=info["workspaceDir"],
        token=info["token"],
    ) as client:
        project = client.projects.open(info["projectId"])

        draft = project.drafts.create(seg_ref, idempotency_key="ms59-guards-draft-01")
        draft_id = draft["draft"]["draftId"]

        # Advance draft once so we have a valid current head AND a genuinely stale head (rev 1)
        roi_init = project.segmentations.read_mask_array(draft["head"], segment_id="seg-tumor", roi_ijk=roi_ijk)
        roi_init.array[0, 0, 0] = 1
        step1 = project.segmentations.apply_mask_array(
            draft_id=draft_id,
            expected_head=draft["head"],
            roi=roi_init,
            idempotency_key="ms59-guards-advance-once",
        )
        current_head = step1["head"]
        stale_head = draft["head"]
        assert current_head["revision"] > stale_head["revision"]

        bundle = project.algorithm.read_roi_arrays(
            vol_ref,
            roi_ijk=roi_ijk,
            source_segmentation=current_head,
            segment_id="seg-tumor",
        )
        assert bundle.mask is not None
        base_alg_meta = {
            "algorithmName": "ms59-guard-probe",
            "algorithmVersion": "1.0.0",
            "environment": "python-3.12-numpy-2",
            "parameters": {},
        }
        base_inputs = {
            "sourceVolume": bundle.source_volume.to_dict(),
            "sourceVolumeDigestSha256": bundle.source_volume_digest_sha256,
            "sourceSegmentation": current_head,
            "sourceSegmentationContentDigestSha256": bundle.mask.source_segmentation_content_digest_sha256,
            "sourceSegmentLogicalMaskSha256": bundle.mask.source_segment_logical_mask_sha256,
            "verifiedInputDigestSha256": bundle.verified_input_digest_sha256,
        }

        # --- Guard 1: Stale expected_head (409 ConflictError) ---
        roi_stale = project.segmentations.read_mask_array(current_head, segment_id="seg-tumor", roi_ijk=roi_ijk)
        roi_stale.array[0, 0, 1] = 1
        with pytest.raises(ConflictError) as stale_exc:
            project.segmentations.apply_mask_array(
                draft_id=draft_id,
                expected_head=stale_head,
                roi=roi_stale,
                idempotency_key="ms59-guard-stale-patch",
            )
        assert stale_exc.value.code == "REVISION_CONFLICT"
        assert stale_exc.value.http_status == 409

        # --- Guard 2: Wrong axis order / transposed shape (dx, dy, dz) instead of (dz, dy, dx) ---
        transposed = np.transpose(bundle.mask.copy_array(), (2, 1, 0))  # (9, 7, 5) instead of (5, 7, 9)
        with pytest.raises(ValidationError) as ax_exc:
            project.algorithm.submit_mask_array(
                transposed,
                result_type="local-mask-draft",
                target_grid=bundle.source_grid,
                target_segment_id="seg-tumor",
                offset_ijk=bundle.offset_xyz,
                draft_id=draft_id,
                expected_head=current_head,
                expected_roi_dimensions_xyz=bundle.mask.dimensions_xyz,
                declared_algorithm=base_alg_meta,
                declared_inputs=base_inputs,
                idempotency_key="ms59-guard-axis-local",
            )
        assert ax_exc.value.code == "INVALID_ARGUMENT"
        assert ax_exc.value.details is not None
        assert ax_exc.value.details["reason"] == "AXIS_ORDER_MISMATCH"

        # Also test server-side shape/byte-length mismatch via direct submit_result
        sess = project.uploads.create_session()
        bad_len_bytes = bytes(100)  # wrong byte length vs 9*7*5 = 315
        staged_bad_len = project.uploads.stage_file(sess["uploadSessionId"], "wrong_shape.bin", bad_len_bytes)
        with pytest.raises(ValidationError) as srv_shape_exc:
            project.algorithm.submit_result(
                {
                    "uploadSessionId": sess["uploadSessionId"],
                    "fileName": staged_bad_len["file"]["fileName"],
                    "expectedSha256": hashlib.sha256(bad_len_bytes).hexdigest(),
                    "expectedByteLength": len(bad_len_bytes),
                },
                result_type="local-mask-draft",
                declared_algorithm=base_alg_meta,
                declared_inputs=base_inputs,
                target_grid=bundle.source_grid,
                mask_payload={
                    "format": "raw-u8",
                    "dtype": "uint8",
                    "dimensionsXYZ": [9, 7, 5],
                    "offsetIjk": [4, 3, 2],
                    "storageOrder": "x-fastest",
                    "targetSegmentId": "seg-tumor",
                    "draftId": draft_id,
                    "expectedHead": current_head,
                },
                idempotency_key="ms59-guard-shape-server",
            )
        assert srv_shape_exc.value.code in {"INVALID_ARGUMENT", "CORRUPT_ASSET"}

        # --- Guard 3: Wrong dtype (float32 / int16) & non-binary uint8 values (2) ---
        for bad_arr in (
            bundle.mask.copy_array().astype(np.float32),
            bundle.mask.copy_array().astype(np.int16),
        ):
            with pytest.raises(ValidationError) as dt_exc:
                project.algorithm.submit_mask_array(
                    bad_arr,
                    result_type="local-mask-draft",
                    target_grid=bundle.source_grid,
                    target_segment_id="seg-tumor",
                    offset_ijk=bundle.offset_xyz,
                    draft_id=draft_id,
                    expected_head=current_head,
                    declared_algorithm=base_alg_meta,
                    declared_inputs=base_inputs,
                    idempotency_key="ms59-guard-dtype-local",
                )
            assert dt_exc.value.code == "INVALID_ARGUMENT"

        non_bin = bundle.mask.copy_array()
        non_bin[1, 1, 1] = 2
        with pytest.raises(ValidationError) as nb_exc:
            project.algorithm.submit_mask_array(
                non_bin,
                result_type="local-mask-draft",
                target_grid=bundle.source_grid,
                target_segment_id="seg-tumor",
                offset_ijk=bundle.offset_xyz,
                draft_id=draft_id,
                expected_head=current_head,
                declared_algorithm=base_alg_meta,
                declared_inputs=base_inputs,
                idempotency_key="ms59-guard-nonbin-local",
            )
        assert nb_exc.value.code == "INVALID_ARGUMENT"

        # Server-side non-binary uint8 value (contains 2) rejected by worker/Core!
        nb_bytes = non_bin.tobytes(order="C")
        staged_nb = project.uploads.stage_file(sess["uploadSessionId"], "non_binary.bin", nb_bytes)
        with pytest.raises(ValidationError) as srv_nb_exc:
            project.algorithm.submit_result(
                {
                    "uploadSessionId": sess["uploadSessionId"],
                    "fileName": staged_nb["file"]["fileName"],
                    "expectedSha256": hashlib.sha256(nb_bytes).hexdigest(),
                    "expectedByteLength": len(nb_bytes),
                },
                result_type="local-mask-draft",
                declared_algorithm=base_alg_meta,
                declared_inputs=base_inputs,
                target_grid=bundle.source_grid,
                mask_payload={
                    "format": "raw-u8",
                    "dtype": "uint8",
                    "dimensionsXYZ": [9, 7, 5],
                    "offsetIjk": [4, 3, 2],
                    "storageOrder": "x-fastest",
                    "targetSegmentId": "seg-tumor",
                    "draftId": draft_id,
                    "expectedHead": current_head,
                },
                idempotency_key="ms59-guard-nonbin-server",
            )
        assert srv_nb_exc.value.code in {"INVALID_ARGUMENT", "UNSUPPORTED_FORMAT"}

        # --- Guard 4: Out-of-ROI & Out-of-bounds writes ---
        # 4a. Out of authorized ROI via algorithm.submit_mask_array -> 403 PermissionDeniedError
        strict_auth_roi = [5, 11, 4, 9, 3, 6]
        out_of_roi_arr = bundle.mask.copy_array()
        out_of_roi_arr[0, 0, 0] = 0 if out_of_roi_arr[0, 0, 0] == 1 else 1  # global (4,3,2) is OUTSIDE strict_auth_roi!
        with pytest.raises(PermissionDeniedError) as oor_exc:
            project.algorithm.submit_mask_array(
                out_of_roi_arr,
                result_type="local-mask-draft",
                target_grid=bundle.source_grid,
                target_segment_id="seg-tumor",
                offset_ijk=bundle.offset_xyz,
                draft_id=draft_id,
                expected_head=current_head,
                authorized_roi_ijk=strict_auth_roi,
                declared_algorithm=base_alg_meta,
                declared_inputs=base_inputs,
                idempotency_key="ms59-guard-out-of-roi-alg",
            )
        assert oor_exc.value.code == "PERMISSION_DENIED"
        assert oor_exc.value.http_status == 403

        # 4b. Out of authorized ROI via segmentations.apply_mask_array -> 403 PermissionDeniedError
        roi_oor = project.segmentations.read_mask_array(current_head, segment_id="seg-tumor", roi_ijk=roi_ijk)
        roi_oor.array[0, 0, 2] = 1  # global (6, 3, 2) is outside strict_auth_roi [5..11, 4..9, 3..6]
        with pytest.raises(PermissionDeniedError) as patch_oor_exc:
            project.segmentations.apply_mask_array(
                draft_id=draft_id,
                expected_head=current_head,
                roi=roi_oor,
                roi_ijk=strict_auth_roi,
                idempotency_key="ms59-guard-out-of-roi-patch",
            )
        assert patch_oor_exc.value.code == "PERMISSION_DENIED"
        assert patch_oor_exc.value.http_status == 403

        # 4c. Out of grid bounds offset -> ValidationError (400 INVALID_ARGUMENT)
        with pytest.raises(ValidationError) as oob_exc:
            project.algorithm.submit_mask_array(
                bundle.mask.copy_array(),
                result_type="local-mask-draft",
                target_grid=bundle.source_grid,
                target_segment_id="seg-tumor",
                offset_ijk=(15, 10, 8),  # 15+9=24 > 18!
                draft_id=draft_id,
                expected_head=current_head,
                declared_algorithm=base_alg_meta,
                declared_inputs=base_inputs,
                idempotency_key="ms59-guard-oob-offset",
            )
        assert oob_exc.value.code == "INVALID_ARGUMENT"

        # Confirm draft head NEVER advanced after ALL 4 negative guard categories!
        draft_after = project.drafts.inspect(draft_id)
        assert draft_after["draft"]["head"] == current_head


def test_live_cross_process_notebook_close_and_resume(
    oblique_server: ObliqueServerHandle,
) -> None:
    """
    AC3:
    - Subprocess 1 (Notebook kernel 1) opens a draft, edits local NumPy ROI, submits async
      `algorithm.submit_mask_array(..., wait=False)`, records `job_id`, and EXITS!
    - Subprocess 2 (brand-new process after Notebook close) discovers Core via `.service/discovery.json`,
      resumes `job_id` via `client.jobs.resume(job_id)`, validates & submits review, and
      cross-checks the resulting revision via Medical CLI and TypeScript SDK!
    """
    info = oblique_server.info
    vol_ref = f"{info['volumeRef']['id']}@{info['volumeRef']['revision']}"
    seg_ref = f"{info['segmentationRef']['id']}@{info['segmentationRef']['revision']}"

    submit_script = """
import json, sys
from medical_spatial import MedicalSpatialClient

cfg = json.loads(sys.argv[1])
roi_ijk = [4, 13, 3, 10, 2, 7]
with MedicalSpatialClient.connect(workspace_dir=cfg["workspaceDir"], token=cfg["token"]) as client:
    project = client.projects.open(cfg["projectId"])
    draft = project.drafts.create(cfg["segRef"], idempotency_key="ms59-xproc-draft-01")
    bundle = project.algorithm.read_roi_arrays(
        cfg["volRef"],
        roi_ijk=roi_ijk,
        source_segmentation=cfg["segRef"],
        segment_id="seg-tumor",
    )
    edited = bundle.mask.copy_array()
    edited[0, 1, 0:5] = 1  # +5 voxels inside ROI
    handle = project.algorithm.submit_mask_array(
        edited,
        result_type="local-mask-draft",
        target_grid=bundle.source_grid,
        target_segment_id="seg-tumor",
        offset_ijk=bundle.offset_xyz,
        draft_id=draft["draft"]["draftId"],
        expected_head=draft["head"],
        authorized_roi_ijk=roi_ijk,
        declared_algorithm={
            "algorithmName": "notebook-cross-process-refiner",
            "algorithmVersion": "1.0.0",
            "environment": "python-3.12-numpy-2",
            "parameters": {"added": 5},
        },
        declared_inputs={
            "sourceVolume": bundle.source_volume.to_dict(),
            "sourceVolumeDigestSha256": bundle.source_volume_digest_sha256,
            "sourceSegmentation": bundle.mask.segmentation.to_dict(),
            "sourceSegmentationContentDigestSha256": bundle.mask.source_segmentation_content_digest_sha256,
            "sourceSegmentLogicalMaskSha256": bundle.mask.source_segment_logical_mask_sha256,
            "verifiedInputDigestSha256": bundle.verified_input_digest_sha256,
        },
        idempotency_key="ms59-xproc-submit-01",
        wait=False,
    )
    print(json.dumps({
        "jobId": handle.job_id,
        "draftId": draft["draft"]["draftId"],
        "editedRoiSha256": bundle.mask.diff_summary(edited)["afterPackedSha256"],
    }))
"""

    resume_script = """
import json, sys
from medical_spatial import MedicalSpatialClient

cfg = json.loads(sys.argv[1])
with MedicalSpatialClient.connect(workspace_dir=cfg["workspaceDir"], token=cfg["token"]) as client:
    project = client.projects.open(cfg["projectId"])
    job = client.jobs.resume(cfg["jobId"], timeout_s=60.0)
    cand = job["result"]["publishedArtifact"]
    val = project.reviews.validate_candidate(cand, draft_id=cfg["draftId"])
    assert val["passed"] is True
    rev = project.drafts.submit_review(
        draft_id=cfg["draftId"],
        expected_candidate=cand,
        validation_id=val["validationId"],
        expected_content_hash=val["contentHash"],
        note="Resumed in fresh process after Notebook close",
        idempotency_key="ms59-xproc-review-01",
    )
    roi_after = project.segmentations.read_mask_array(
        cand,
        segment_id="seg-tumor",
        roi_ijk=[4, 13, 3, 10, 2, 7],
        encoding="u8-base64",
    )
    print(json.dumps({
        "jobId": job["jobId"],
        "status": job["status"],
        "candidateRef": cand,
        "reviewId": rev["reviewId"],
        "contentHash": val["contentHash"],
        "roiAfterPackedSha256": roi_after.before_packed_sha256,
    }))
"""

    env = _clean_local_env()
    p1 = subprocess.run(
        [
            sys.executable,
            "-c",
            submit_script,
            json.dumps(
                {
                    "workspaceDir": info["workspaceDir"],
                    "token": info["token"],
                    "projectId": info["projectId"],
                    "volRef": vol_ref,
                    "segRef": seg_ref,
                }
            ),
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert p1.returncode == 0, f"Subprocess 1 failed:\nSTDOUT:{p1.stdout}\nSTDERR:{p1.stderr}"
    p1_out = json.loads(p1.stdout.strip())

    # Subprocess 1 has completely exited; now Subprocess 2 attaches & completes review
    p2 = subprocess.run(
        [
            sys.executable,
            "-c",
            resume_script,
            json.dumps(
                {
                    "workspaceDir": info["workspaceDir"],
                    "token": info["token"],
                    "projectId": info["projectId"],
                    "jobId": p1_out["jobId"],
                    "draftId": p1_out["draftId"],
                }
            ),
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert p2.returncode == 0, f"Subprocess 2 failed:\nSTDOUT:{p2.stdout}\nSTDERR:{p2.stderr}"
    p2_out = json.loads(p2.stdout.strip())

    assert p2_out["jobId"] == p1_out["jobId"]
    assert p2_out["status"] == "succeeded"
    assert p2_out["roiAfterPackedSha256"] == p1_out["editedRoiSha256"]

    # Cross-check resumed job & committed review via Medical CLI AND TypeScript SDK
    cli_env = {
        "MS_SERVICE_URL": info["baseUrl"],
        "MS_TOKEN": info["token"],
        "MS_WORKSPACE_ID": info["workspaceId"],
        "MS_PROJECT_ID": info["projectId"],
    }
    rc, out, err = _run_cli(["jobs", "status", p1_out["jobId"], "--json"], env_extra=cli_env)
    assert rc == 0, f"CLI jobs status failed: {err}"
    cli_job = json.loads(out)["data"]
    assert cli_job["status"] == "succeeded"
    assert cli_job["result"]["publishedArtifact"] == p2_out["candidateRef"]

    ts_out = _run_ts_verify(
        {
            "baseUrl": info["baseUrl"],
            "token": info["token"],
            "workspaceId": info["workspaceId"],
            "projectId": info["projectId"],
            "candidateRef": p2_out["candidateRef"],
            "reviewId": p2_out["reviewId"],
            "inspectAlgorithmResult": True,
            "jobId": p1_out["jobId"],
        }
    )
    assert ts_out["job"]["status"] == "succeeded"
    assert ts_out["review"]["reviewId"] == p2_out["reviewId"]
    assert ts_out["review"]["contentHash"] == p2_out["contentHash"]
    assert ts_out["algorithmResult"]["callerDeclared"]["algorithmName"] == "notebook-cross-process-refiner"
