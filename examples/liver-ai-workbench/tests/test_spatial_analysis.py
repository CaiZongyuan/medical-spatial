from __future__ import annotations

from pathlib import Path

import nibabel as nib
import numpy as np
from fastapi.testclient import TestClient

from liver_ai_workbench.atlas_io import (
    nifti_bytes_from_zyx,
    read_nifti_as_zyx,
    write_nifti_from_zyx,
)
from liver_ai_workbench.bundle import write_review_bundle
from liver_ai_workbench.models import SyntheticHeuristicPredictor
from liver_ai_workbench.server import create_app
from liver_ai_workbench.spatial_analysis import (
    audit_lesion_predictions,
    run_full_liver_analysis,
    simulate_resection_plan,
    trace_vessel_risk_paths,
)


def _make_synthetic_liver_scene() -> tuple[np.ndarray, dict[str, np.ndarray], list[tuple[str, np.ndarray]]]:
    """Build a small deterministic 3D liver + vessel + overlapping lesions + Couinaud scene."""
    nz, ny, nx = 24, 32, 32
    affine_lps = np.array(
        [
            [1.0, 0.0, 0.0, -16.0],
            [0.0, 1.0, 0.0, -16.0],
            [0.0, 0.0, 2.0, -24.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )

    zz, yy, xx = np.ogrid[:nz, :ny, :nx]
    liver = ((xx - 16) / 11.0) ** 2 + ((yy - 16) / 10.0) ** 2 + ((zz - 12) / 8.0) ** 2 <= 1.0

    # Portal vein trunk running vertically in Y with a branch in X
    portal = np.zeros((nz, ny, nx), dtype=bool)
    portal[10:15, 8:24, 15:18] = True
    portal[11:14, 15:18, 10:24] = True
    portal &= liver

    # Hepatic vein trunk slightly superior
    hepatic = np.zeros((nz, ny, nx), dtype=bool)
    hepatic[14:17, 10:22, 12:15] = True
    hepatic &= liver

    # Three lesions: L1 and L2 intentionally overlap (nested), L3 is missed by AI prediction
    l1 = ((xx - 20) ** 2 + (yy - 16) ** 2 + (zz - 12) ** 2) <= 9
    l2 = ((xx - 20) ** 2 + (yy - 16) ** 2 + (zz - 12) ** 2) <= 4  # strictly inside L1
    l3 = ((xx - 10) ** 2 + (yy - 16) ** 2 + (zz - 12) ** 2) <= 4  # distinct, AI misses it

    # AI predicts L1 partially and misses L3 completely
    pred_tumor = ((xx - 21) ** 2 + (yy - 16) ** 2 + (zz - 12) ** 2) <= 9
    # AI vessels miss half of the portal branch
    pred_vessels = portal.copy()
    pred_vessels[:, :, 18:] = False

    # Couinaud segments: right side (x >= 16) => S5..S8, left side (x < 16) => S1..S4
    couinaud = np.zeros((nz, ny, nx), dtype=np.uint8)
    couinaud[liver & (xx < 16) & (zz < 12)] = 2
    couinaud[liver & (xx < 16) & (zz >= 12)] = 4
    couinaud[liver & (xx >= 16) & (zz < 12)] = 6
    couinaud[liver & (xx >= 16) & (zz >= 12)] = 8

    ct_hu = np.full((nz, ny, nx), -900, dtype=np.int16)
    ct_hu[liver] = 80
    ct_hu[portal | hepatic] = 220
    ct_hu[l1 | l3] = 10

    masks = {
        "ct_hu": ct_hu,
        "liver": liver,
        "portal": portal,
        "hepatic": hepatic,
        "pred_tumor": pred_tumor,
        "pred_vessels": pred_vessels,
        "couinaud": couinaud,
    }
    lesions = [("Lesion_01", l1), ("Lesion_02", l2), ("Lesion_03", l3)]
    return affine_lps, masks, lesions


def test_nifti_lps_ras_roundtrip_exact(tmp_path: Path) -> None:
    affine_lps, masks, _ = _make_synthetic_liver_scene()
    out_file = write_nifti_from_zyx(masks["ct_hu"], affine_lps, tmp_path / "ct.nii.gz")

    img = nib.load(str(out_file))
    assert img.header.get_xyzt_units()[0] == "mm"
    assert int(img.header["sform_code"]) == 1
    assert int(img.header["qform_code"]) == 1

    zyx_back, lps_back = read_nifti_as_zyx(out_file)
    assert zyx_back.shape == masks["ct_hu"].shape
    assert np.array_equal(zyx_back, masks["ct_hu"])
    assert np.allclose(lps_back, affine_lps, atol=1e-6)

    gz_bytes = nifti_bytes_from_zyx(masks["liver"].astype(np.uint8), affine_lps, dtype=np.uint8)
    assert len(gz_bytes) > 64


def test_lesion_audit_detects_overlap_double_count_and_missed_lesion() -> None:
    affine_lps, masks, lesions = _make_synthetic_liver_scene()
    audit = audit_lesion_predictions(
        lesions=lesions,
        predicted_tumor_zyx=masks["pred_tumor"],
        voxel_to_world_lps=affine_lps,
        couinaud_segments_zyx=masks["couinaud"],
        portal_mask_zyx=masks["portal"],
        hepatic_mask_zyx=masks["hepatic"],
    )
    assert audit["lesionCount"] == 3
    assert audit["missedCount"] == 1
    assert audit["missedLesions"] == ["Lesion_03"]
    assert audit["doubleCountedOverlapMl"] > 0.0
    assert audit["naiveSumVolumeMl"] > audit["unionReferenceVolumeMl"]
    assert 0.0 < audit["unionDice"] < 1.0


def test_vessel_risk_tracing_and_couinaud_resection_simulation() -> None:
    affine_lps, masks, lesions = _make_synthetic_liver_scene()

    tracing = trace_vessel_risk_paths(
        portal_mask_zyx=masks["portal"],
        hepatic_mask_zyx=masks["hepatic"],
        predicted_vessels_zyx=masks["pred_vessels"],
        lesions=lesions,
        voxel_to_world_lps=affine_lps,
        liver_mask_zyx=masks["liver"],
    )
    assert len(tracing["portal"]["routes"]) == 3
    assert tracing["portal"]["skeletonPointCount"] > 0
    # Lesion_01 is near the right portal branch where AI missed voxels
    l1_route = next(r for r in tracing["portal"]["routes"] if r["lesionLabel"] == "Lesion_01")
    assert l1_route["pointCount"] >= 2
    assert l1_route["missingPointCount"] > 0

    plan_right = simulate_resection_plan(
        couinaud_segments_zyx=masks["couinaud"],
        removed_segments=[5, 6, 7, 8],
        lesions=lesions,
        voxel_to_world_lps=affine_lps,
        liver_mask_zyx=masks["liver"],
        plan_name="Right Lobe",
    )
    assert 0.2 < plan_right["retainedFraction"] < 0.8
    assert plan_right["retainedLesionUnionVolumeMl"] > 0.0
    fates = {row["label"]: row["fate"] for row in plan_right["lesionFates"]}
    assert fates["Lesion_01"] == "fully-resected"
    assert fates["Lesion_03"] == "fully-retained"


def test_fastapi_service_predict_raw_and_viewer(tmp_path: Path) -> None:
    affine_lps, masks, lesions = _make_synthetic_liver_scene()
    ct_file = write_nifti_from_zyx(masks["ct_hu"], affine_lps, tmp_path / "synth_ct.nii.gz")

    # Smoke predictor runs cleanly in-process
    pred = SyntheticHeuristicPredictor().predict(ct_file, tmp_path / "out_masks")
    assert len(pred.masks) >= 2

    analysis = run_full_liver_analysis(
        voxel_to_world_lps=affine_lps,
        liver_mask_zyx=masks["liver"],
        lesions=lesions,
        predicted_tumor_zyx=masks["pred_tumor"],
        portal_mask_zyx=masks["portal"],
        hepatic_mask_zyx=masks["hepatic"],
        predicted_vessels_zyx=masks["pred_vessels"],
        couinaud_segments_zyx=masks["couinaud"],
    )

    bundles_dir = tmp_path / "bundles"
    write_review_bundle(
        bundles_dir / "synth01",
        case_id="synth01",
        title="Synthetic Test",
        shape_zyx=masks["ct_hu"].shape,
        voxel_to_world_lps=affine_lps,
        surfaces=[],
        analysis=analysis,
        core_refs={},
    )

    app = create_app(bundles_dir=bundles_dir)
    client = TestClient(app)

    h = client.get("/health")
    assert h.status_code == 200
    assert h.json()["status"] == "ok"

    v = client.get("/viewer")
    assert v.status_code == 200
    assert "Medical Spatial" in v.text

    cases = client.get("/v1/cases").json()["cases"]
    assert len(cases) == 1 and cases[0]["caseId"] == "synth01"

    with ct_file.open("rb") as fh:
        resp = client.post(
            "/v1/predict/raw",
            params={"backend": "heuristic-smoke", "task": "liver_vessels"},
            files={"ct": ("synth_ct.nii.gz", fh, "application/gzip")},
        )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["masks"]) >= 2
    dl = client.get(body["masks"][0]["downloadUrl"])
    assert dl.status_code == 200
    assert len(dl.content) > 32

    # Live catalog & model configuration endpoints
    cat = client.get("/v1/catalog")
    assert cat.status_code == 200
    cat_ids = {c["id"] for c in cat.json()["cases"]}
    assert {"synthetic-liver-phantom", "tcia-crlm-ct-1005", "idc-nsclc-lung1-215", "liver-atlas-case01"}.issubset(cat_ids)

    models_before = client.get("/v1/models")
    assert models_before.status_code == 200
    assert len(models_before.json()["models"]) == 3

    saved_cfg = client.post(
        "/v1/models/config",
        json={"backend": "http", "task": "liver_full", "device": "cpu", "modelEndpoint": "http://127.0.0.1:49999"},
    )
    assert saved_cfg.status_code == 200
    assert saved_cfg.json()["config"]["backend"] == "http"
    assert saved_cfg.json()["config"]["modelEndpoint"] == "http://127.0.0.1:49999"

    # Declarative Case Directory & runnable uv scripts endpoints
    cdir = client.get("/v1/case-directory")
    assert cdir.status_code == 200
    dir_cases = cdir.json()["cases"]
    assert len(dir_cases) >= 4
    c01 = next(c for c in dir_cases if c["id"] == "case01")
    assert len(c01["scripts"]) >= 2

    src = client.get("/v1/case-directory/case01/scripts/fetch-and-build-3d/source")
    assert src.status_code == 200
    assert "run_liver_atlas_case.py" in src.json()["scriptFile"]
    assert "def main()" in src.json()["source"]

    bad_src = client.get("/v1/case-directory/case01/scripts/not-a-script/source")
    assert bad_src.status_code == 404


