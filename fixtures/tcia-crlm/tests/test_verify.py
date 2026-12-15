"""Public-entrypoint tests for fixtures/tcia-crlm/verify.py and fetch.py."""

from __future__ import annotations

import hashlib
import http.server
import io
import json
import os
import pathlib
import subprocess
import sys
import threading
import zipfile
from typing import Any

import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate
from pydicom.sequence import Sequence
from pydicom.uid import ExplicitVRLittleEndian, UID

FIXTURE_DIR = pathlib.Path(__file__).resolve().parents[1]
VERIFY_SCRIPT = FIXTURE_DIR / "verify.py"
FETCH_SCRIPT = FIXTURE_DIR / "fetch.py"
REAL_MANIFEST = FIXTURE_DIR / "manifest.json"
REAL_POLICY = FIXTURE_DIR / "blind-eval-policy.json"

CT_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.2"
SEG_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.66.4"
STUDY_UID = "1.2.826.0.1.3680043.8.498.10001"
FOR_UID = "1.2.826.0.1.3680043.8.498.10002"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.10003"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.10004"
SEG_SOP_UID = "1.2.826.0.1.3680043.8.498.10099"


def _sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _run_script(
    script: pathlib.Path,
    args: list[str],
    env_override: dict[str, str] | None = None,
) -> tuple[int, dict[str, Any], str]:
    env = None
    if env_override is not None:
        env = {**os.environ, **env_override}
    proc = subprocess.run(
        [sys.executable, str(script), *args],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    assert proc.stdout.strip(), f"Empty stdout (rc={proc.returncode}); stderr={proc.stderr!r}"
    parsed = json.loads(proc.stdout)
    return proc.returncode, parsed, proc.stdout


def _build_synthetic_fixture(
    root: pathlib.Path,
    *,
    ct_ts: str = str(ExplicitVRLittleEndian),
    seg_type: str = "BINARY",
    seg_bad_ref: bool = False,
    seg_shift_ipp_mm: float = 0.0,
    ct_z_positions: list[float] | None = None,
    patient_id: str = "CRLM-CT-1005",
) -> tuple[pathlib.Path, pathlib.Path]:
    data_dir = root / "data"
    (data_dir / "ct").mkdir(parents=True, exist_ok=True)
    (data_dir / "seg").mkdir(parents=True, exist_ok=True)

    rows, cols = 8, 8
    z_positions = ct_z_positions if ct_z_positions is not None else [-10.0, -8.5, -7.0, -5.5]
    nz = len(z_positions)
    dx, dy, dz = 0.5, 0.5, 1.5
    origin = [-2.0, -3.0, z_positions[0]]
    iop = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]

    ct_instances: list[dict[str, Any]] = []
    ct_sops: list[str] = []

    # Build CT slices with descending InstanceNumber relative to +Z and SliceThickness != dz
    for z, z_mm in enumerate(z_positions):
        sop = f"1.2.826.0.1.3680043.8.498.1010{z}"
        ct_sops.append(sop)
        rel = f"ct/{sop}.dcm"
        fpath = data_dir / rel

        file_meta = FileMetaDataset()
        file_meta.MediaStorageSOPClassUID = UID(CT_SOP_CLASS)
        file_meta.MediaStorageSOPInstanceUID = UID(sop)
        file_meta.TransferSyntaxUID = UID(ct_ts)

        ds = FileDataset(str(fpath), {}, file_meta=file_meta, preamble=b"\0" * 128)
        ds.PatientID = patient_id
        ds.StudyInstanceUID = STUDY_UID
        ds.SeriesInstanceUID = CT_SERIES_UID
        ds.SOPClassUID = CT_SOP_CLASS
        ds.SOPInstanceUID = sop
        ds.FrameOfReferenceUID = FOR_UID
        ds.Modality = "CT"
        ds.SeriesNumber = 101
        ds.InstanceNumber = 100 - z  # Reverse relative to +Z
        ds.Rows = rows
        ds.Columns = cols
        ds.PixelSpacing = [dy, dx]
        ds.SliceThickness = 2.5  # Deliberately differs from 1.5 mm physical spacing
        ds.ImageOrientationPatient = iop
        ds.ImagePositionPatient = [origin[0], origin[1], z_mm]
        ds.SamplesPerPixel = 1
        ds.PhotometricInterpretation = "MONOCHROME2"
        ds.BitsAllocated = 16
        ds.BitsStored = 16
        ds.HighBit = 15
        ds.PixelRepresentation = 1
        ds.RescaleSlope = 1.0
        ds.RescaleIntercept = -1024.0

        # Deterministic pixel pattern: stored value = 1024 + 100*z + 10*y + x -> HU = 100*z + 10*y + x
        grid_y, grid_x = np.meshgrid(np.arange(rows, dtype=np.int16), np.arange(cols, dtype=np.int16), indexing="ij")
        pix = (1024 + 100 * z + 10 * grid_y + grid_x).astype(np.int16)
        if UID(ct_ts).is_compressed:
            ds.PixelData = encapsulate([pix.tobytes()])
            ds["PixelData"].is_undefined_length = True
            ds["PixelData"].VR = "OB"
        else:
            ds.PixelData = pix.tobytes()
        ds.save_as(fpath, enforce_file_format=True)

        ct_instances.append(
            {
                "zIndex": z,
                "relativePath": rel,
                "sopInstanceUID": sop,
                "instanceNumber": 100 - z,
                "byteLength": fpath.stat().st_size,
                "sha256": _sha256(fpath),
                "transferSyntaxUID": ct_ts,
                "imagePositionPatient": [origin[0], origin[1], z_mm],
            }
        )

    # Build multi-frame SEG with 2 overlapping segments and sparse slices (z=0 and z=3 empty!)
    # Segment #1 (Liver): z=1 and z=2, x in [1,5), y in [1,5) -> 16*2 = 32 voxels
    # Segment #2 (Tumor_1): z=2 only, x in [2,4), y in [2,4) -> 4 voxels (100% overlap with Liver)
    frame_specs = [
        (1, 1, np.zeros((rows, cols), dtype=np.uint8)),
        (1, 2, np.zeros((rows, cols), dtype=np.uint8)),
        (2, 2, np.zeros((rows, cols), dtype=np.uint8)),
    ]
    frame_specs[0][2][1:5, 1:5] = 1
    frame_specs[1][2][1:5, 1:5] = 1
    frame_specs[2][2][2:4, 2:4] = 1

    seg_rel = f"seg/{SEG_SOP_UID}.dcm"
    seg_path = data_dir / seg_rel
    seg_meta = FileMetaDataset()
    seg_meta.MediaStorageSOPClassUID = UID(SEG_SOP_CLASS)
    seg_meta.MediaStorageSOPInstanceUID = UID(SEG_SOP_UID)
    seg_meta.TransferSyntaxUID = ExplicitVRLittleEndian

    seg_ds = FileDataset(str(seg_path), {}, file_meta=seg_meta, preamble=b"\0" * 128)
    seg_ds.PatientID = patient_id
    seg_ds.StudyInstanceUID = STUDY_UID
    seg_ds.SeriesInstanceUID = SEG_SERIES_UID
    seg_ds.SOPClassUID = SEG_SOP_CLASS
    seg_ds.SOPInstanceUID = SEG_SOP_UID
    seg_ds.FrameOfReferenceUID = FOR_UID
    seg_ds.Modality = "SEG"
    seg_ds.SeriesNumber = 100
    seg_ds.InstanceNumber = 1
    seg_ds.SegmentationType = seg_type
    seg_ds.Rows = rows
    seg_ds.Columns = cols
    seg_ds.NumberOfFrames = len(frame_specs)
    seg_ds.SamplesPerPixel = 1
    seg_ds.PhotometricInterpretation = "MONOCHROME2"
    if seg_type == "BINARY":
        seg_ds.BitsAllocated = 1
        seg_ds.BitsStored = 1
        seg_ds.HighBit = 0
        seg_ds.PixelRepresentation = 0
        flat_bits = np.concatenate([f[2].reshape(-1) for f in frame_specs])
        seg_ds.PixelData = np.packbits(flat_bits, bitorder="little").tobytes()
    else:
        seg_ds.BitsAllocated = 8
        seg_ds.BitsStored = 8
        seg_ds.HighBit = 7
        seg_ds.PixelRepresentation = 0
        seg_ds.PixelData = np.stack([f[2] * 255 for f in frame_specs], axis=0).tobytes()

    seg_seq = Sequence()
    for sn, label in [(1, "Liver"), (2, "Tumor_1")]:
        item = Dataset()
        item.SegmentNumber = sn
        item.SegmentLabel = label
        item.SegmentAlgorithmType = "MANUAL"
        seg_seq.append(item)
    seg_ds.SegmentSequence = seg_seq

    shared_fg = Dataset()
    po_item = Dataset()
    po_item.ImageOrientationPatient = iop
    shared_fg.PlaneOrientationSequence = Sequence([po_item])
    pm_item = Dataset()
    pm_item.PixelSpacing = [dy, dx]
    pm_item.SliceThickness = dz
    pm_item.SpacingBetweenSlices = dz
    shared_fg.PixelMeasuresSequence = Sequence([pm_item])
    seg_ds.SharedFunctionalGroupsSequence = Sequence([shared_fg])

    pffgs = Sequence()
    for idx, (sn, z_idx, _mask) in enumerate(frame_specs):
        fg = Dataset()
        sid = Dataset()
        sid.ReferencedSegmentNumber = sn
        fg.SegmentIdentificationSequence = Sequence([sid])

        pp = Dataset()
        shift = seg_shift_ipp_mm if idx == 2 else 0.0
        pp.ImagePositionPatient = [origin[0] + shift, origin[1], z_positions[z_idx]]
        fg.PlanePositionSequence = Sequence([pp])

        src = Dataset()
        src.ReferencedSOPClassUID = CT_SOP_CLASS
        src.ReferencedSOPInstanceUID = "1.2.826.0.1.3680043.8.498.999999" if (seg_bad_ref and idx == 2) else ct_sops[z_idx]
        deriv = Dataset()
        deriv.SourceImageSequence = Sequence([src])
        fg.DerivationImageSequence = Sequence([deriv])
        pffgs.append(fg)
    seg_ds.PerFrameFunctionalGroupsSequence = pffgs
    seg_ds.save_as(seg_path, enforce_file_format=True)

    voxel_to_world = [
        dx, 0.0, 0.0, origin[0],
        0.0, dy, 0.0, origin[1],
        0.0, 0.0, dz, origin[2],
        0.0, 0.0, 0.0, 1.0,
    ]
    manifest = {
        "schemaVersion": 1,
        "manifestVersion": "1.0.0-test",
        "fixtureId": "synthetic-crlm-test",
        "role": "default-visible-public-case",
        "source": {"apiBaseUrl": "https://example.invalid/nbia-api/services/v1"},
        "case": {
            "patientId": patient_id,
            "studyInstanceUID": STUDY_UID,
            "frameOfReferenceUID": FOR_UID,
        },
        "series": {
            "ct": {
                "seriesInstanceUID": CT_SERIES_UID,
                "transferSyntaxUID": ct_ts,
                "instances": ct_instances,
            },
            "seg": {
                "seriesInstanceUID": SEG_SERIES_UID,
                "segmentationType": "BINARY",
                "transferSyntaxUID": str(ExplicitVRLittleEndian),
                "instances": [
                    {
                        "relativePath": seg_rel,
                        "sopInstanceUID": SEG_SOP_UID,
                        "instanceNumber": 1,
                        "byteLength": seg_path.stat().st_size,
                        "sha256": _sha256(seg_path),
                        "transferSyntaxUID": str(ExplicitVRLittleEndian),
                    }
                ],
            },
        },
        "regularGrid": {
            "spatial": {
                "frameId": f"dicom-for:{FOR_UID}",
                "dicomFrameOfReferenceUID": FOR_UID,
                "coordinateSystem": "LPS",
                "unit": "mm",
            },
            "dimensionsXYZ": [cols, rows, nz],
            "spacingXYZ": [dx, dy, dz],
            "originLPS": origin,
            "imageOrientationPatient": iop,
            "voxelToWorld": voxel_to_world,
            "storageOrder": "x-fastest",
            "dtype": "int16",
            "tolerances": {
                "spacingMm": 1e-3,
                "lateralDriftMm": 1e-2,
                "orientationCosine": 1e-5,
                "segFrameIppMm": 1e-2,
                "landmarkLpsMm": 1e-4,
            },
        },
        "segments": [
            {
                "segmentNumber": 1,
                "segmentLabel": "Liver",
                "voxelCount": 32,
                "boundingBoxXYZHalfOpen": {"minXYZ": [1, 1, 1], "maxXYZ": [5, 5, 3]},
            },
            {
                "segmentNumber": 2,
                "segmentLabel": "Tumor_1",
                "voxelCount": 4,
                "boundingBoxXYZHalfOpen": {"minXYZ": [2, 2, 2], "maxXYZ": [4, 4, 3]},
            },
        ],
        "segmentOverlaps": [
            {
                "segmentNumbers": [1, 2],
                "segmentLabels": ["Liver", "Tumor_1"],
                "overlapVoxelCount": 4,
            }
        ],
        "landmarks": [
            {
                "id": "tumor_overlap",
                "voxelXYZ": [2, 3, 2],
                "lpsMm": [-1.0, -1.5, -7.0],
                "hu": 232.0,
                "segmentNumbers": [1, 2],
            },
            {
                "id": "liver_only",
                "voxelXYZ": [1, 1, 1],
                "lpsMm": [-1.5, -2.5, -8.5],
                "hu": 111.0,
                "segmentNumbers": [1],
            },
            {
                "id": "empty_slice_origin",
                "voxelXYZ": [0, 0, 0],
                "lpsMm": [-2.0, -3.0, -10.0],
                "hu": 0.0,
                "segmentNumbers": [],
            },
        ],
    }
    manifest_path = root / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return data_dir, manifest_path


def test_verify_happy_path_and_no_leaked_paths(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path)
    code, report, raw_out = _run_script(
        VERIFY_SCRIPT,
        ["--dir", str(data_dir), "--manifest", str(manifest_path), "--policy", str(REAL_POLICY)],
    )
    assert code == 0
    assert report["status"] == "pass"
    assert all(report["checks"].values())
    assert report["summary"]["verifiedFileCount"] == 5
    assert report["summary"]["segSegmentationType"] == "BINARY"
    assert report["summary"]["verifiedSegmentCount"] == 2
    assert report["summary"]["verifiedLandmarkCount"] == 3
    assert report["errors"] == []
    # Ensure no absolute local host path leaks into public JSON output
    assert str(tmp_path) not in raw_out


def test_verify_missing_file_fails_with_pinpoint_error(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path)
    victim = next((data_dir / "ct").glob("*.dcm"))
    expected_rel = f"ct/{victim.name}"
    victim.unlink()

    code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code == 1
    assert report["status"] == "fail"
    assert any(e["code"] == "MISSING_FILE" and e["target"] == expected_rel for e in report["errors"])


def test_verify_unexpected_file_fails(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path)
    (data_dir / "ct" / "stray.dcm").write_bytes(b"stray")

    code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code == 1
    assert any(e["code"] == "UNEXPECTED_FILE" and e["target"] == "ct/stray.dcm" for e in report["errors"])


def test_verify_corrupted_single_byte_pinpoints_sha256_mismatch(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path)
    victim = next((data_dir / "seg").glob("*.dcm"))
    expected_rel = f"seg/{victim.name}"
    raw = bytearray(victim.read_bytes())
    raw[-1] ^= 0x01
    victim.write_bytes(bytes(raw))

    code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code == 1
    assert report["status"] == "fail"
    sha_errs = [e for e in report["errors"] if e["code"] == "SHA256_MISMATCH"]
    assert len(sha_errs) == 1
    assert sha_errs[0]["target"] == expected_rel
    assert sha_errs[0]["details"]["expected"] != sha_errs[0]["details"]["actual"]


def test_verify_rejects_unsupported_transfer_syntax(tmp_path: pathlib.Path) -> None:
    # JPEG 2000 Lossless (1.2.840.10008.1.2.4.90) is outside the P0 supported transfer syntax whitelist
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path, ct_ts="1.2.840.10008.1.2.4.90")
    code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code == 1
    assert any(e["code"] == "UNSUPPORTED_TRANSFER_SYNTAX" for e in report["errors"])


def test_verify_rejects_non_binary_seg_fractional_and_labelmap(tmp_path: pathlib.Path) -> None:
    for bad_type in ("FRACTIONAL", "LABELMAP"):
        sub = tmp_path / bad_type.lower()
        data_dir, manifest_path = _build_synthetic_fixture(sub, seg_type=bad_type)
        code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
        assert code == 1
        assert any(
            e["code"] == "UNSUPPORTED_SEGMENTATION_TYPE" and e["details"]["actual"] == bad_type
            for e in report["errors"]
        )


def test_verify_rejects_seg_dangling_source_ref_and_ipp_mismatch(tmp_path: pathlib.Path) -> None:
    sub_ref = tmp_path / "bad_ref"
    data_dir, manifest_path = _build_synthetic_fixture(sub_ref, seg_bad_ref=True)
    code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code == 1
    assert any(e["code"] == "SEG_DANGLING_SOURCE_REF" for e in report["errors"])

    sub_ipp = tmp_path / "bad_ipp"
    data_dir2, manifest_path2 = _build_synthetic_fixture(sub_ipp, seg_shift_ipp_mm=2.5)
    code2, report2, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir2), "--manifest", str(manifest_path2)])
    assert code2 == 1
    assert any(e["code"] == "SEG_FRAME_POSITION_MISMATCH" for e in report2["errors"])


def test_verify_rejects_irregular_ct_slice_spacing(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path, ct_z_positions=[-10.0, -8.5, -5.0, -3.5])
    code, report, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code == 1
    assert any(e["code"] == "IRREGULAR_SLICE_SPACING" for e in report["errors"])


def test_fetch_enforces_blind_eval_policy_and_empty_dir(tmp_path: pathlib.Path) -> None:
    # 1. Blind holdout patient ID must be rejected before any network call
    holdout_root = tmp_path / "holdout"
    _data_dir, holdout_manifest = _build_synthetic_fixture(holdout_root, patient_id="CRLM-CT-1155")
    out_empty = tmp_path / "empty_out"
    code, report, _ = _run_script(
        FETCH_SCRIPT,
        ["--out", str(out_empty), "--manifest", str(holdout_manifest), "--policy", str(REAL_POLICY)],
    )
    assert code == 2
    assert any(e["code"] == "BLIND_EVAL_HOLDOUT_VIOLATION" for e in report["errors"])

    # 2. Non-empty output directory must be rejected without --force
    non_empty = tmp_path / "non_empty"
    non_empty.mkdir()
    (non_empty / "existing.txt").write_text("occupied", encoding="utf-8")
    code2, report2, _ = _run_script(
        FETCH_SCRIPT,
        ["--out", str(non_empty), "--manifest", str(REAL_MANIFEST), "--policy", str(REAL_POLICY)],
    )
    assert code2 == 2
    assert any(e["code"] == "NON_EMPTY_OUTPUT_DIR" for e in report2["errors"])


def test_committed_manifest_and_blind_policy_consistency() -> None:
    manifest = json.loads(REAL_MANIFEST.read_text(encoding="utf-8"))
    policy = json.loads(REAL_POLICY.read_text(encoding="utf-8"))

    assert manifest["schemaVersion"] == 1
    assert manifest["source"]["doi"] == "10.7937/QXK2-QG03"
    assert manifest["case"]["patientId"] == policy["visibleDefaultCase"]["patientId"]
    assert manifest["series"]["seg"]["segmentationType"] == "BINARY"
    assert len(manifest["regularGrid"]["voxelToWorld"]) == 16
    assert len(manifest["landmarks"]) >= 3
    assert manifest["licensing"]["ct"]["licenseId"] == "CC-BY-4.0"
    assert manifest["licensing"]["seg"]["licenseId"] == "CC-BY-4.0"
    assert len(manifest["excludedCandidates"]) >= 1
    assert policy["blindEvalHoldout"]["groundTruthCommittedInRepo"] is False


def test_rejects_non_default_role_and_missing_policy_fail_closed(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path)

    # 1. Non-default role must be rejected in both verify.py and fetch.py
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["role"] = "custom-eval-shadow"
    bad_role_manifest = tmp_path / "bad_role_manifest.json"
    bad_role_manifest.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    code_v, report_v, _ = _run_script(
        VERIFY_SCRIPT,
        ["--dir", str(data_dir), "--manifest", str(bad_role_manifest), "--policy", str(REAL_POLICY)],
    )
    assert code_v == 1
    assert report_v["checks"]["blindEvalSeparation"] is False
    assert any(e["code"] == "BLIND_EVAL_HOLDOUT_VIOLATION" for e in report_v["errors"])

    code_f, report_f, _ = _run_script(
        FETCH_SCRIPT,
        ["--out", str(tmp_path / "out_role"), "--manifest", str(bad_role_manifest), "--policy", str(REAL_POLICY)],
    )
    assert code_f == 2
    assert any(e["code"] == "BLIND_EVAL_HOLDOUT_VIOLATION" for e in report_f["errors"])

    # 2. Missing --policy must fail closed (never silently fall back to pass)
    missing_policy = tmp_path / "does-not-exist-policy.json"
    code_vp, report_vp, raw_vp = _run_script(
        VERIFY_SCRIPT,
        ["--dir", str(data_dir), "--manifest", str(manifest_path), "--policy", str(missing_policy)],
    )
    assert code_vp == 1
    assert report_vp["status"] == "fail"
    assert report_vp["checks"]["blindEvalSeparation"] is False
    assert any(e["code"] == "POLICY_FILE_NOT_FOUND" for e in report_vp["errors"])
    assert str(tmp_path) not in raw_vp

    code_fp, report_fp, _ = _run_script(
        FETCH_SCRIPT,
        ["--out", str(tmp_path / "out_missing_policy"), "--manifest", str(manifest_path), "--policy", str(missing_policy)],
    )
    assert code_fp == 2
    assert any(e["code"] == "POLICY_FILE_NOT_FOUND" for e in report_fp["errors"])


def test_rejects_unsupported_schema_version_in_manifest_and_policy(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path)

    # 1. Unsupported manifest schemaVersion != 1
    bad_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    bad_manifest["schemaVersion"] = 2
    bad_manifest_path = tmp_path / "manifest_v2.json"
    bad_manifest_path.write_text(json.dumps(bad_manifest, indent=2), encoding="utf-8")

    code_vm, report_vm, _ = _run_script(
        VERIFY_SCRIPT,
        ["--dir", str(data_dir), "--manifest", str(bad_manifest_path), "--policy", str(REAL_POLICY)],
    )
    assert code_vm == 1
    assert any(e["code"] == "UNSUPPORTED_SCHEMA_VERSION" and e["target"] == "manifest.json" for e in report_vm["errors"])

    code_fm, report_fm, _ = _run_script(
        FETCH_SCRIPT,
        ["--out", str(tmp_path / "out_v2"), "--manifest", str(bad_manifest_path), "--policy", str(REAL_POLICY)],
    )
    assert code_fm == 2
    assert any(e["code"] == "UNSUPPORTED_SCHEMA_VERSION" and e["target"] == "manifest.json" for e in report_fm["errors"])

    # 2. Unsupported policy schemaVersion != 1
    bad_policy = json.loads(REAL_POLICY.read_text(encoding="utf-8"))
    bad_policy["schemaVersion"] = 99
    bad_policy_path = tmp_path / "policy_v99.json"
    bad_policy_path.write_text(json.dumps(bad_policy, indent=2), encoding="utf-8")

    code_vp, report_vp, _ = _run_script(
        VERIFY_SCRIPT,
        ["--dir", str(data_dir), "--manifest", str(manifest_path), "--policy", str(bad_policy_path)],
    )
    assert code_vp == 1
    assert report_vp["checks"]["blindEvalSeparation"] is False
    assert any(
        e["code"] == "UNSUPPORTED_SCHEMA_VERSION" and e["target"] == "blind-eval-policy.json"
        for e in report_vp["errors"]
    )

    code_fp, report_fp, _ = _run_script(
        FETCH_SCRIPT,
        ["--out", str(tmp_path / "out_p99"), "--manifest", str(manifest_path), "--policy", str(bad_policy_path)],
    )
    assert code_fp == 2
    assert any(
        e["code"] == "UNSUPPORTED_SCHEMA_VERSION" and e["target"] == "blind-eval-policy.json"
        for e in report_fp["errors"]
    )


def test_fetch_rejects_zip_path_traversal(tmp_path: pathlib.Path) -> None:
    data_dir, manifest_path = _build_synthetic_fixture(tmp_path / "src")
    ct_file = next((data_dir / "ct").glob("*.dcm"))
    ct_bytes = ct_file.read_bytes()

    # Build a ZIP containing a real CT DICOM whose manifest relativePath attempts '../escape.dcm'
    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w") as zf:
        zf.writestr("slice0.dcm", ct_bytes)
    zip_payload = zip_buf.getvalue()

    class _ZipHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(len(zip_payload)))
            self.end_headers()
            self.wfile.write(zip_payload)

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _ZipHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # Case A: manifest relativePath tries parent directory escape
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["source"]["apiBaseUrl"] = f"http://127.0.0.1:{port}/nbia-api/services/v1"
        manifest["series"]["ct"]["instances"][0]["relativePath"] = "../escaped.dcm"
        evil_manifest = tmp_path / "evil_manifest.json"
        evil_manifest.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        out_dir = tmp_path / "fetch_out"
        code, report, _ = _run_script(
            FETCH_SCRIPT,
            ["--out", str(out_dir), "--manifest", str(evil_manifest), "--policy", str(REAL_POLICY)],
            env_override={"NO_PROXY": "127.0.0.1,localhost", "HTTP_PROXY": "", "HTTPS_PROXY": ""},
        )
        assert code == 2
        assert any(e["code"] == "PATH_TRAVERSAL_REJECTED" for e in report["errors"])
        assert not (tmp_path / "escaped.dcm").exists()
    finally:
        server.shutdown()
        server.server_close()

    # Case B: crafted DICOM with path-traversal SOPInstanceUID
    sys.path.insert(0, str(FIXTURE_DIR))
    import fetch as fetch_mod  # noqa: E402

    evil_ds = pydicom.dcmread(io.BytesIO(ct_bytes))
    evil_ds.SOPInstanceUID = "../../evil_uid"
    bad_dcm_buf = io.BytesIO()
    evil_ds.save_as(bad_dcm_buf, enforce_file_format=True)
    bad_zip_buf = io.BytesIO()
    with zipfile.ZipFile(bad_zip_buf, "w") as zf:
        zf.writestr("evil.dcm", bad_dcm_buf.getvalue())

    out_dir_b = tmp_path / "fetch_out_b"
    out_dir_b.mkdir()
    try:
        fetch_mod._extract_series_zip(bad_zip_buf.getvalue(), out_dir_b, {}, "ct")
        raise AssertionError("Expected PathTraversalError for non-UID SOPInstanceUID")
    except fetch_mod.PathTraversalError:
        pass
    assert not (tmp_path / "evil_uid.dcm").exists()


def test_verify_rejects_nonuniform_ct_slice_and_undefined_seg_number(tmp_path: pathlib.Path) -> None:
    # 1. Non-uniform PixelSpacing on slice 1..N-1
    sub_ps = tmp_path / "nonuniform_ps"
    data_dir, manifest_path = _build_synthetic_fixture(sub_ps)
    ct_files = sorted((data_dir / "ct").glob("*.dcm"))
    ds1 = pydicom.dcmread(ct_files[1])
    ds1.PixelSpacing = [0.9, 0.9]
    ds1.save_as(ct_files[1], enforce_file_format=True)
    # Refresh manifest byteLength & sha256 so integrity passes and geometry check catches it
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for inst in manifest["series"]["ct"]["instances"]:
        if inst["relativePath"] == f"ct/{ct_files[1].name}":
            inst["byteLength"] = ct_files[1].stat().st_size
            inst["sha256"] = _sha256(ct_files[1])
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    code_ps, report_ps, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir), "--manifest", str(manifest_path)])
    assert code_ps == 1
    assert any(e["code"] == "GRID_MISMATCH" and "PixelSpacing" in e["message"] for e in report_ps["errors"])

    # 2. Undefined ReferencedSegmentNumber in SEG (must return structured error, not KeyError)
    sub_seg = tmp_path / "undef_seg"
    data_dir2, manifest_path2 = _build_synthetic_fixture(sub_seg)
    seg_file = next((data_dir2 / "seg").glob("*.dcm"))
    seg_ds = pydicom.dcmread(seg_file)
    seg_ds.PerFrameFunctionalGroupsSequence[0].SegmentIdentificationSequence[0].ReferencedSegmentNumber = 99
    seg_ds.save_as(seg_file, enforce_file_format=True)
    manifest2 = json.loads(manifest_path2.read_text(encoding="utf-8"))
    manifest2["series"]["seg"]["instances"][0]["byteLength"] = seg_file.stat().st_size
    manifest2["series"]["seg"]["instances"][0]["sha256"] = _sha256(seg_file)
    manifest_path2.write_text(json.dumps(manifest2, indent=2), encoding="utf-8")

    code_seg, report_seg, _ = _run_script(VERIFY_SCRIPT, ["--dir", str(data_dir2), "--manifest", str(manifest_path2)])
    assert code_seg == 1
    assert any(
        e["code"] == "SEG_UNDEFINED_SEGMENT_NUMBER" and e["details"]["segmentNumber"] == 99
        for e in report_seg["errors"]
    )
