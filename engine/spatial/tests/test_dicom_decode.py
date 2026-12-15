"""Offline public-entrypoint tests for DICOM CT + multi-frame BINARY SEG decoding.

Exercises both:
- CLI entrypoint: `python -m medical_spatial_engine.decode_probe`
- Stdio JSONL worker operation: `dicom.decodePair`
"""

from __future__ import annotations

import json
import os
import pathlib
import random
import re
import subprocess
import sys
from typing import Any

import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate
from pydicom.sequence import Sequence
from pydicom.uid import (
    CTImageStorage,
    ExplicitVRLittleEndian,
    SegmentationStorage,
    UID,
)

from medical_spatial_engine.dicom_decode import compute_canonical_logical_mask_sha256

WINDOWS_PATH_RE = re.compile(r"(?:^|[\s\"'`(])([A-Za-z]:\\[^\s\"'`)]+)")
POSIX_USER_PATH_RE = re.compile(r"/(?:Users|home|root|var|tmp|opt|etc|usr)/[^\s\"'`)]+")

STUDY_UID = "1.2.826.0.1.3680043.8.498.10001"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.10002"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.10003"
SEG_SOP_UID = "1.2.826.0.1.3680043.8.498.10004"
FOR_UID = "1.2.826.0.1.3680043.8.498.10005"


def _assert_no_local_path_leak(raw_text: str) -> None:
    assert not WINDOWS_PATH_RE.search(raw_text), f"Leaked Windows path in output: {raw_text[:300]}"
    assert not POSIX_USER_PATH_RE.search(raw_text), f"Leaked POSIX path in output: {raw_text[:300]}"


def _run_cli(
    args: list[str],
    *,
    extra_env: dict[str, str] | None = None,
) -> tuple[dict[str, Any], str, int]:
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.decode_probe", *args],
        capture_output=True,
        text=True,
        timeout=60,
        env=env,
        check=False,
    )
    _assert_no_local_path_leak(proc.stdout)
    parsed = json.loads(proc.stdout)
    return parsed, proc.stderr, proc.returncode


def _run_worker(
    messages: list[dict[str, Any]],
    *,
    extra_env: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], str, int]:
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [sys.executable, "-m", "medical_spatial_engine.worker"],
        input="\n".join(json.dumps(m) for m in messages) + "\n",
        capture_output=True,
        text=True,
        timeout=60,
        env=env,
        check=False,
    )
    _assert_no_local_path_leak(proc.stdout)
    responses = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    return responses, proc.stderr, proc.returncode


def _make_ct_slice(
    *,
    z_index: int,
    sop_uid: str,
    ipp: tuple[float, float, float],
    iop: tuple[float, float, float, float, float, float] = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0),
    pixel_spacing_yx: tuple[float, float] = (0.8, 0.75),
    rows: int = 16,
    cols: int = 20,
    instance_number: int = 1,
    rescale_slope: float = 1.0,
    rescale_intercept: float = -1024.0,
    slice_thickness: float = 2.5,
    frame_of_reference_uid: str = FOR_UID,
    transfer_syntax_uid: str = str(ExplicitVRLittleEndian),
    sop_class_uid: str = str(CTImageStorage),
    number_of_frames: int | None = None,
    pixel_plane: np.ndarray | None = None,
) -> FileDataset:
    file_meta = FileMetaDataset()
    file_meta.MediaStorageSOPClassUID = UID(sop_class_uid)
    file_meta.MediaStorageSOPInstanceUID = UID(sop_uid)
    file_meta.TransferSyntaxUID = UID(transfer_syntax_uid)
    file_meta.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")

    ds = FileDataset("", {}, file_meta=file_meta, preamble=b"\0" * 128)
    ds.PatientID = "SYNTH-LIVER-001"
    ds.Modality = "CT"
    ds.SOPClassUID = UID(sop_class_uid)
    ds.SOPInstanceUID = UID(sop_uid)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(CT_SERIES_UID)
    ds.FrameOfReferenceUID = UID(frame_of_reference_uid)
    ds.InstanceNumber = instance_number
    ds.ImagePositionPatient = [float(v) for v in ipp]
    ds.ImageOrientationPatient = [float(v) for v in iop]
    ds.PixelSpacing = [float(pixel_spacing_yx[0]), float(pixel_spacing_yx[1])]
    ds.SliceThickness = float(slice_thickness)
    ds.Rows = rows
    ds.Columns = cols
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 16
    ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 1
    ds.RescaleSlope = float(rescale_slope)
    ds.RescaleIntercept = float(rescale_intercept)
    if number_of_frames is not None:
        ds.NumberOfFrames = number_of_frames

    if pixel_plane is None:
        yy, xx = np.mgrid[0:rows, 0:cols]
        pixel_plane = (1000 + z_index * 50 + yy * 3 + xx).astype("<i2")
        pixel_plane[0, 0] = -2000  # simulates GE FOV corner padding
    else:
        pixel_plane = np.ascontiguousarray(pixel_plane, dtype="<i2")

    ds.PixelData = pixel_plane.tobytes(order="C")
    return ds


def _pack_binary_seg_frames(frames: list[np.ndarray]) -> bytes:
    if not frames:
        return b""
    flat_bits = np.concatenate([(f > 0).astype(np.uint8).ravel(order="C") for f in frames])
    packed = np.packbits(flat_bits, bitorder="little")
    return packed.tobytes()


def _make_seg_dataset(
    *,
    segments_meta: list[tuple[int, str]],
    frame_specs: list[dict[str, Any]],
    rows: int = 16,
    cols: int = 20,
    iop: tuple[float, float, float, float, float, float] = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0),
    pixel_spacing_yx: tuple[float, float] = (0.8, 0.75),
    frame_of_reference_uid: str = FOR_UID,
    segmentation_type: str = "BINARY",
    transfer_syntax_uid: str = str(ExplicitVRLittleEndian),
) -> FileDataset:
    file_meta = FileMetaDataset()
    file_meta.MediaStorageSOPClassUID = SegmentationStorage
    file_meta.MediaStorageSOPInstanceUID = UID(SEG_SOP_UID)
    file_meta.TransferSyntaxUID = UID(transfer_syntax_uid)
    file_meta.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")

    ds = FileDataset("", {}, file_meta=file_meta, preamble=b"\0" * 128)
    ds.PatientID = "SYNTH-LIVER-001"
    ds.Modality = "SEG"
    ds.SOPClassUID = SegmentationStorage
    ds.SOPInstanceUID = UID(SEG_SOP_UID)
    ds.StudyInstanceUID = UID(STUDY_UID)
    ds.SeriesInstanceUID = UID(SEG_SERIES_UID)
    ds.FrameOfReferenceUID = UID(frame_of_reference_uid)
    ds.SegmentationType = segmentation_type
    ds.Rows = rows
    ds.Columns = cols
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    if segmentation_type == "BINARY":
        ds.BitsAllocated = 1
        ds.BitsStored = 1
        ds.HighBit = 0
    else:
        ds.BitsAllocated = 8
        ds.BitsStored = 8
        ds.HighBit = 7
    ds.PixelRepresentation = 0
    ds.NumberOfFrames = len(frame_specs)

    seg_seq = Sequence()
    for sn, label in segments_meta:
        item = Dataset()
        item.SegmentNumber = sn
        item.SegmentLabel = label
        item.SegmentAlgorithmType = "MANUAL"
        seg_seq.append(item)
    ds.SegmentSequence = seg_seq

    shared = Dataset()
    po_item = Dataset()
    po_item.ImageOrientationPatient = [float(v) for v in iop]
    shared.PlaneOrientationSequence = Sequence([po_item])
    pm_item = Dataset()
    pm_item.PixelSpacing = [float(pixel_spacing_yx[0]), float(pixel_spacing_yx[1])]
    shared.PixelMeasuresSequence = Sequence([pm_item])
    ds.SharedFunctionalGroupsSequence = Sequence([shared])

    pf_seq = Sequence()
    frame_arrays: list[np.ndarray] = []
    for spec in frame_specs:
        fg = Dataset()
        sid = Dataset()
        sid.ReferencedSegmentNumber = int(spec["segmentNumber"])
        fg.SegmentIdentificationSequence = Sequence([sid])

        pp = Dataset()
        pp.ImagePositionPatient = [float(v) for v in spec["ipp"]]
        fg.PlanePositionSequence = Sequence([pp])

        if "refSop" in spec and spec["refSop"] is not None:
            src_item = Dataset()
            src_item.ReferencedSOPClassUID = CTImageStorage
            src_item.ReferencedSOPInstanceUID = UID(spec["refSop"])
            deriv = Dataset()
            deriv.SourceImageSequence = Sequence([src_item])
            fg.DerivationImageSequence = Sequence([deriv])

        pf_seq.append(fg)
        frame_arrays.append(spec["mask"])

    ds.PerFrameFunctionalGroupsSequence = pf_seq
    if segmentation_type == "BINARY":
        ds.PixelData = _pack_binary_seg_frames(frame_arrays)
    else:
        ds.PixelData = b"".join(arr.astype(np.uint8).tobytes() for arr in frame_arrays)
    return ds


def _build_synthetic_pair(
    base_dir: pathlib.Path,
    *,
    shuffle_ct: bool = False,
    shuffle_seg: bool = False,
    non_uniform_rescale: bool = False,
) -> dict[str, Any]:
    """Create a complete synthetic 6-slice CT + 4-segment overlapping sparse BINARY SEG pair."""
    ct_dir = base_dir / "ct"
    seg_dir = base_dir / "seg"
    ct_dir.mkdir(parents=True, exist_ok=True)
    seg_dir.mkdir(parents=True, exist_ok=True)

    nz, ny, nx = 6, 16, 20
    origin = (-100.0, -50.0, -200.0)
    dz = 1.5
    ct_slices_info: list[dict[str, Any]] = []
    expected_ct = np.zeros((nz, ny, nx), dtype="<i2")

    for z in range(nz):
        sop = f"1.2.826.0.1.3680043.8.498.2000{z}"
        ipp = (origin[0], origin[1], origin[2] + z * dz)
        slope = 1.0 if not non_uniform_rescale else (1.0 + 0.25 * (z % 2))
        intercept = -1024.0 if not non_uniform_rescale else (-1024.0 + 10.0 * z)
        yy, xx = np.mgrid[0:ny, 0:nx]
        plane = (1024 + z * 40 + yy * 2 + xx).astype("<i2")
        plane[0, 0] = -2000  # raw -2000 -> -3024 HU when slope=1, intercept=-1024
        expected_ct[z] = plane
        ds = _make_ct_slice(
            z_index=z,
            sop_uid=sop,
            ipp=ipp,
            rows=ny,
            cols=nx,
            instance_number=100 - z,  # intentionally reversed!
            rescale_slope=slope,
            rescale_intercept=intercept,
            slice_thickness=2.5,  # intentionally != 1.5 mm physical dz!
            pixel_plane=plane,
        )
        ct_slices_info.append({"z": z, "sop": sop, "ipp": ipp, "ds": ds, "slope": slope, "intercept": intercept})

    write_order = list(range(nz))
    if shuffle_ct:
        rng = random.Random(42)
        rng.shuffle(write_order)

    for file_idx, z in enumerate(write_order):
        fname = f"shuffle_{file_idx:03d}.dcm" if shuffle_ct else f"slice_{z:03d}.dcm"
        pydicom.dcmwrite(ct_dir / fname, ct_slices_info[z]["ds"], enforce_file_format=True)

    # Ground-truth masks (4 segments: Liver, Tumor_1 inside Liver, Vessel partial overlap, EmptySeg with 0 frames)
    gt_masks: dict[int, np.ndarray] = {
        1: np.zeros((nz, ny, nx), dtype=np.uint8),
        2: np.zeros((nz, ny, nx), dtype=np.uint8),
        3: np.zeros((nz, ny, nx), dtype=np.uint8),
        4: np.zeros((nz, ny, nx), dtype=np.uint8),
    }
    gt_masks[1][1:5, 3:12, 4:15] = 1  # Liver (slices 1..4; 0 and 5 omitted)
    gt_masks[2][2:4, 5:9, 6:11] = 1  # Tumor_1 (fully inside Liver on slices 2..3)
    gt_masks[3][2:5, 8:14, 10:18] = 1  # Vessel (partially overlaps Liver & extends outside)
    # Segment 4 stays completely empty (0 frames referenced -> 6 zero-filled slices)

    frame_specs: list[dict[str, Any]] = []
    for sn in (1, 2, 3):
        for z in range(nz):
            plane = gt_masks[sn][z]
            if np.any(plane) or (sn == 3 and z == 1):  # include 1 explicit all-zero frame for sn=3
                frame_specs.append(
                    {
                        "segmentNumber": sn,
                        "z": z,
                        "refSop": ct_slices_info[z]["sop"],
                        "ipp": ct_slices_info[z]["ipp"],
                        "mask": plane,
                    }
                )

    if shuffle_seg:
        rng = random.Random(99)
        rng.shuffle(frame_specs)

    seg_ds = _make_seg_dataset(
        segments_meta=[(1, "Liver"), (2, "Tumor_1"), (3, "Vessel"), (4, "EmptyStructure")],
        frame_specs=frame_specs,
        rows=ny,
        cols=nx,
    )
    seg_path = seg_dir / "seg.dcm"
    pydicom.dcmwrite(seg_path, seg_ds, enforce_file_format=True)

    return {
        "ct_dir": ct_dir,
        "seg_file": seg_path,
        "expected_ct": expected_ct,
        "gt_masks": gt_masks,
        "ct_slices": ct_slices_info,
    }


def test_shuffled_ct_and_shuffled_seg_exact_recovery_and_zero_xor(tmp_path: pathlib.Path) -> None:
    ordered = _build_synthetic_pair(tmp_path / "ordered", shuffle_ct=False, shuffle_seg=False, non_uniform_rescale=True)
    shuffled = _build_synthetic_pair(tmp_path / "shuffled", shuffle_ct=True, shuffle_seg=True, non_uniform_rescale=True)

    landmarks = [
        {"id": "origin_corner", "voxelXYZ": [0, 0, 0]},
        {"id": "tumor_inside_liver", "voxelXYZ": [7, 6, 2]},
        {"id": "liver_vessel_overlap", "voxelXYZ": [12, 10, 3]},
        {"id": "vessel_only", "voxelXYZ": [16, 12, 4]},
    ]
    lm_path = tmp_path / "landmarks.json"
    lm_path.write_text(json.dumps(landmarks), encoding="utf-8")

    out_ordered = tmp_path / "out_ordered"
    out_shuffled = tmp_path / "out_shuffled"

    res_ord, stderr_ord, rc_ord = _run_cli(
        [
            "--ct-dir",
            str(ordered["ct_dir"]),
            "--seg-file",
            str(ordered["seg_file"]),
            "--out-dir",
            str(out_ordered),
            "--landmarks",
            str(lm_path),
            "--report",
            str(tmp_path / "report_ord.json"),
        ]
    )
    assert rc_ord == 0, stderr_ord

    res_shuf, stderr_shuf, rc_shuf = _run_cli(
        [
            "--ct-dir",
            str(shuffled["ct_dir"]),
            "--seg-file",
            str(shuffled["seg_file"]),
            "--out-dir",
            str(out_shuffled),
            "--landmarks",
            str(lm_path),
            "--report",
            str(tmp_path / "report_shuf.json"),
        ]
    )
    assert rc_shuf == 0, stderr_shuf

    # Core physical & logical invariants must be 100% identical despite shuffled CT filenames & SEG frames
    assert res_ord["ct"]["grid"] == res_shuf["ct"]["grid"]
    assert res_ord["ct"]["rawBinarySha256"] == res_shuf["ct"]["rawBinarySha256"]
    assert res_ord["ct"]["sourceSeriesDigestSha256"] == res_shuf["ct"]["sourceSeriesDigestSha256"]
    assert res_ord["ct"]["fovComparison"] == res_shuf["ct"]["fovComparison"]
    assert res_ord["ct"]["fovComparison"]["matchesOriginalFov"] is True
    assert res_ord["ct"]["physicalSliceSpacingMm"] == 1.5
    assert res_ord["ct"]["sliceThicknessTagMm"] == 2.5
    assert res_ord["ct"]["instanceNumberOrderRelativeToNormal"] == "descending"
    assert res_ord["ct"]["rescaleUniform"] is False
    assert res_ord["segments"] == res_shuf["segments"]
    assert res_ord["overlaps"] == res_shuf["overlaps"]
    assert res_ord["huSamples"] == res_shuf["huSamples"]
    assert res_ord["segmentationLogicalDigestSha256"] == res_shuf["segmentationLogicalDigestSha256"]

    # Verify raw CT binary matches ground truth exactly
    ct_bytes = (out_shuffled / "ct.int16.bin").read_bytes()
    decoded_ct = np.frombuffer(ct_bytes, dtype="<i2").reshape((6, 16, 20))
    assert np.array_equal(decoded_ct, ordered["expected_ct"])

    # Verify per-slice HU conversion at landmarks
    by_id = {s["id"]: s for s in res_shuf["huSamples"]}
    assert by_id["origin_corner"]["rawValue"] == -2000.0
    assert by_id["origin_corner"]["hu"] == -3024.0
    assert by_id["origin_corner"]["segmentNumbers"] == []
    assert by_id["tumor_inside_liver"]["segmentNumbers"] == [1, 2]
    assert by_id["liver_vessel_overlap"]["segmentNumbers"] == [1, 3]
    assert by_id["vessel_only"]["segmentNumbers"] == [3]

    # Verify non-uniform per-slice rescale at z=3 (slope=1.25, intercept=-994)
    raw_z3 = float(ordered["expected_ct"][3, 10, 12])
    assert abs(by_id["liver_vessel_overlap"]["hu"] - (raw_z3 * 1.25 - 994.0)) < 1e-5

    # Verify exact zero XOR for every segment mask against ground truth
    for seg_entry in res_shuf["segments"]:
        sn = seg_entry["segmentNumber"]
        mask_bytes = (out_shuffled / seg_entry["relativeMaskPath"]).read_bytes()
        decoded_mask = np.frombuffer(mask_bytes, dtype=np.uint8).reshape((6, 16, 20))
        xor_count = int(np.count_nonzero(np.logical_xor(decoded_mask > 0, ordered["gt_masks"][sn] > 0)))
        assert xor_count == 0, f"Segment {sn} had non-zero XOR: {xor_count}"
        assert seg_entry["voxelCount"] == int(np.count_nonzero(ordered["gt_masks"][sn]))

    # Verify empty segment #4 handled cleanly (zero-filled across all 6 slices)
    seg4 = [s for s in res_shuf["segments"] if s["segmentNumber"] == 4][0]
    assert seg4["voxelCount"] == 0
    assert seg4["zeroFilledSliceCount"] == 6
    assert seg4["boundingBoxXYZHalfOpen"] is None

    # Verify source-to-output mapping preserves frame indices in shuffled order
    assert len(res_shuf["sourceFrameMappings"]) == len(res_ord["sourceFrameMappings"])
    ord_pairs = {(m["segmentNumber"], m["ctSliceIndex"], m["referencedSopInstanceUid"]) for m in res_ord["sourceFrameMappings"]}
    shuf_pairs = {(m["segmentNumber"], m["ctSliceIndex"], m["referencedSopInstanceUid"]) for m in res_shuf["sourceFrameMappings"]}
    assert ord_pairs == shuf_pairs


def test_worker_stdio_dicom_decode_pair_and_allowed_root_guard(tmp_path: pathlib.Path) -> None:
    pair = _build_synthetic_pair(tmp_path / "case", shuffle_ct=True, shuffle_seg=True)
    out_dir = tmp_path / "worker_out"
    restricted_root = tmp_path / "other_sandbox"
    restricted_root.mkdir()

    responses, stderr, rc = _run_worker(
        [
            {
                "schemaVersion": 1,
                "id": "dec-1",
                "type": "operation",
                "operation": "dicom.decodePair",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(pair["ct_dir"]),
                    "segFile": str(pair["seg_file"]),
                    "outDir": str(out_dir),
                    "allowedRoot": str(tmp_path),
                },
            },
            {
                "schemaVersion": 1,
                "id": "dec-denied",
                "type": "operation",
                "operation": "dicom.decodePair",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(pair["ct_dir"]),
                    "segFile": str(pair["seg_file"]),
                    "allowedRoot": str(restricted_root),
                },
            },
            {
                "schemaVersion": 1,
                "id": "dec-v2",
                "type": "operation",
                "operation": "dicom.decodePair",
                "payload": {
                    "schemaVersion": 2,
                    "ctDir": str(pair["ct_dir"]),
                    "segFile": str(pair["seg_file"]),
                },
            },
            {"id": "bye", "type": "shutdown"},
        ]
    )

    assert rc == 0, stderr
    assert len(responses) == 4
    assert responses[0]["ok"] is True
    assert responses[0]["operation"] == "dicom.decodePair"
    assert responses[0]["result"]["status"] == "ok"
    assert responses[0]["result"]["ct"]["sliceCount"] == 6

    assert responses[1]["ok"] is False
    assert responses[1]["error"]["code"] == "PERMISSION_DENIED"

    assert responses[2]["ok"] is False
    assert responses[2]["error"]["code"] == "UNSUPPORTED_SCHEMA_VERSION"


def test_rejects_irregular_ct_slice_spacing(tmp_path: pathlib.Path) -> None:
    pair = _build_synthetic_pair(tmp_path / "case")
    # Perturb slice 3 Z-position by +0.4 mm (non-multiple irregular spacing)
    target = pair["ct_dir"] / "slice_003.dcm"
    ds = pydicom.dcmread(target)
    ds.ImagePositionPatient = [float(ds.ImagePositionPatient[0]), float(ds.ImagePositionPatient[1]), float(ds.ImagePositionPatient[2]) + 0.4]
    pydicom.dcmwrite(target, ds, enforce_file_format=True)

    res, _, rc = _run_cli(["--ct-dir", str(pair["ct_dir"]), "--seg-file", str(pair["seg_file"])])
    assert rc == 1
    assert res["ok"] is False
    assert res["error"]["code"] == "SPATIAL_MISMATCH"
    assert res["error"]["details"]["reason"] == "IRREGULAR_SLICE_SPACING"


def test_rejects_missing_ct_slice_gap(tmp_path: pathlib.Path) -> None:
    pair = _build_synthetic_pair(tmp_path / "case")
    # Remove slice 2 -> gap of 3.0 mm (2x 1.5 mm)
    (pair["ct_dir"] / "slice_002.dcm").unlink()

    res, _, rc = _run_cli(["--ct-dir", str(pair["ct_dir"]), "--seg-file", str(pair["seg_file"])])
    assert rc == 1
    assert res["error"]["code"] == "SPATIAL_MISMATCH"
    assert res["error"]["details"]["reason"] == "MISSING_SLICE_GAP"


def test_rejects_duplicate_ct_slice_position(tmp_path: pathlib.Path) -> None:
    pair = _build_synthetic_pair(tmp_path / "case")
    # Copy slice 2 with a new SOPInstanceUID but identical IPP
    ds = pydicom.dcmread(pair["ct_dir"] / "slice_002.dcm")
    ds.SOPInstanceUID = UID("1.2.826.0.1.3680043.8.498.29999")
    ds.file_meta.MediaStorageSOPInstanceUID = ds.SOPInstanceUID
    pydicom.dcmwrite(pair["ct_dir"] / "dup_slice.dcm", ds, enforce_file_format=True)

    res, _, rc = _run_cli(["--ct-dir", str(pair["ct_dir"]), "--seg-file", str(pair["seg_file"])])
    assert rc == 1
    assert res["error"]["code"] == "SPATIAL_MISMATCH"
    assert res["error"]["details"]["reason"] == "DUPLICATE_SLICE_POSITION"


def test_rejects_ct_iop_change_and_gantry_tilt(tmp_path: pathlib.Path) -> None:
    # 1. IOP change across slices
    pair1 = _build_synthetic_pair(tmp_path / "iop_case")
    p1 = pair1["ct_dir"] / "slice_004.dcm"
    ds1 = pydicom.dcmread(p1)
    ds1.ImageOrientationPatient = [0.0, 1.0, 0.0, -1.0, 0.0, 0.0]
    pydicom.dcmwrite(p1, ds1, enforce_file_format=True)

    res1, _, rc1 = _run_cli(["--ct-dir", str(pair1["ct_dir"]), "--seg-file", str(pair1["seg_file"])])
    assert rc1 == 1
    assert res1["error"]["code"] == "SPATIAL_MISMATCH"
    assert res1["error"]["details"]["reason"] == "IOP_CHANGE_DETECTED"

    # 2. Gantry tilt / lateral drift
    pair2 = _build_synthetic_pair(tmp_path / "tilt_case")
    for z in range(6):
        p2 = pair2["ct_dir"] / f"slice_{z:03d}.dcm"
        ds2 = pydicom.dcmread(p2)
        ds2.ImagePositionPatient = [
            float(ds2.ImagePositionPatient[0]),
            float(ds2.ImagePositionPatient[1]) + z * 0.5,  # lateral shear -> gantry tilt
            float(ds2.ImagePositionPatient[2]),
        ]
        pydicom.dcmwrite(p2, ds2, enforce_file_format=True)

    res2, _, rc2 = _run_cli(["--ct-dir", str(pair2["ct_dir"]), "--seg-file", str(pair2["seg_file"])])
    assert rc2 == 1
    assert res2["error"]["code"] == "SPATIAL_MISMATCH"
    assert res2["error"]["details"]["reason"] == "GANTRY_TILT_OR_LATERAL_DRIFT"


def test_rejects_multiple_frame_of_reference_and_ct_grid_mismatch(tmp_path: pathlib.Path) -> None:
    pair1 = _build_synthetic_pair(tmp_path / "for_case")
    p1 = pair1["ct_dir"] / "slice_001.dcm"
    ds1 = pydicom.dcmread(p1)
    ds1.FrameOfReferenceUID = UID("1.2.826.0.1.3680043.8.498.77777")
    pydicom.dcmwrite(p1, ds1, enforce_file_format=True)
    res1, _, rc1 = _run_cli(["--ct-dir", str(pair1["ct_dir"]), "--seg-file", str(pair1["seg_file"])])
    assert rc1 == 1
    assert res1["error"]["code"] == "SPATIAL_MISMATCH"
    assert res1["error"]["details"]["reason"] == "MULTIPLE_FRAME_OF_REFERENCE"

    pair2 = _build_synthetic_pair(tmp_path / "ps_case")
    p2 = pair2["ct_dir"] / "slice_001.dcm"
    ds2 = pydicom.dcmread(p2)
    ds2.PixelSpacing = [1.0, 1.0]
    pydicom.dcmwrite(p2, ds2, enforce_file_format=True)
    res2, _, rc2 = _run_cli(["--ct-dir", str(pair2["ct_dir"]), "--seg-file", str(pair2["seg_file"])])
    assert rc2 == 1
    assert res2["error"]["code"] == "SPATIAL_MISMATCH"
    assert res2["error"]["details"]["reason"] == "CT_PIXEL_SPACING_MISMATCH"


def test_rejects_dangling_seg_reference_duplicate_frame_and_ipp_mismatch(tmp_path: pathlib.Path) -> None:
    # 1. Dangling ReferencedSOPInstanceUID
    pair1 = _build_synthetic_pair(tmp_path / "dangling")
    seg1 = pydicom.dcmread(pair1["seg_file"])
    seg1.PerFrameFunctionalGroupsSequence[0].DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPInstanceUID = UID("1.2.826.0.1.3680043.8.498.99999999")
    pydicom.dcmwrite(pair1["seg_file"], seg1, enforce_file_format=True)
    res1, _, rc1 = _run_cli(["--ct-dir", str(pair1["ct_dir"]), "--seg-file", str(pair1["seg_file"])])
    assert rc1 == 1
    assert res1["error"]["code"] == "SPATIAL_MISMATCH"
    assert res1["error"]["details"]["reason"] == "DANGLING_SOURCE_SOP_REFERENCE"

    # 2. Duplicate conflicting SEG frame for same (segmentNumber, ctSliceIndex)
    pair2 = _build_synthetic_pair(tmp_path / "dup_frame")
    seg2 = pydicom.dcmread(pair2["seg_file"])
    # Make frame 1 point to the exact same (segmentNumber, ReferencedSOPInstanceUID, IPP) as frame 0
    fg0 = seg2.PerFrameFunctionalGroupsSequence[0]
    fg1 = seg2.PerFrameFunctionalGroupsSequence[1]
    fg1.SegmentIdentificationSequence[0].ReferencedSegmentNumber = fg0.SegmentIdentificationSequence[0].ReferencedSegmentNumber
    fg1.DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPInstanceUID = (
        fg0.DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPInstanceUID
    )
    fg1.PlanePositionSequence[0].ImagePositionPatient = list(fg0.PlanePositionSequence[0].ImagePositionPatient)
    pydicom.dcmwrite(pair2["seg_file"], seg2, enforce_file_format=True)
    res2, _, rc2 = _run_cli(["--ct-dir", str(pair2["ct_dir"]), "--seg-file", str(pair2["seg_file"])])
    assert rc2 == 1
    assert res2["error"]["code"] == "SPATIAL_MISMATCH"
    assert res2["error"]["details"]["reason"] == "DUPLICATE_SEG_FRAME"

    # 3. SEG frame IPP mismatch vs referenced CT slice
    pair3 = _build_synthetic_pair(tmp_path / "ipp_mismatch")
    seg3 = pydicom.dcmread(pair3["seg_file"])
    ipp = [float(v) for v in seg3.PerFrameFunctionalGroupsSequence[0].PlanePositionSequence[0].ImagePositionPatient]
    seg3.PerFrameFunctionalGroupsSequence[0].PlanePositionSequence[0].ImagePositionPatient = [ipp[0] + 2.0, ipp[1], ipp[2]]
    pydicom.dcmwrite(pair3["seg_file"], seg3, enforce_file_format=True)
    res3, _, rc3 = _run_cli(["--ct-dir", str(pair3["ct_dir"]), "--seg-file", str(pair3["seg_file"])])
    assert rc3 == 1
    assert res3["error"]["code"] == "SPATIAL_MISMATCH"
    assert res3["error"]["details"]["reason"] == "SEG_FRAME_POSITION_MISMATCH"


def test_rejects_seg_mismatched_grid_frame_spacing_and_undefined_segment(tmp_path: pathlib.Path) -> None:
    # 1. Mismatched SEG FrameOfReferenceUID
    pair1 = _build_synthetic_pair(tmp_path / "seg_for")
    seg1 = pydicom.dcmread(pair1["seg_file"])
    seg1.FrameOfReferenceUID = UID("1.2.826.0.1.3680043.8.498.88888")
    pydicom.dcmwrite(pair1["seg_file"], seg1, enforce_file_format=True)
    res1, _, rc1 = _run_cli(["--ct-dir", str(pair1["ct_dir"]), "--seg-file", str(pair1["seg_file"])])
    assert rc1 == 1
    assert res1["error"]["code"] == "SPATIAL_MISMATCH"
    assert res1["error"]["details"]["reason"] == "FRAME_OF_REFERENCE_MISMATCH"

    # 2. Mismatched SEG PixelSpacing
    pair2 = _build_synthetic_pair(tmp_path / "seg_ps")
    seg2 = pydicom.dcmread(pair2["seg_file"])
    seg2.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0].PixelSpacing = [1.2, 1.2]
    pydicom.dcmwrite(pair2["seg_file"], seg2, enforce_file_format=True)
    res2, _, rc2 = _run_cli(["--ct-dir", str(pair2["ct_dir"]), "--seg-file", str(pair2["seg_file"])])
    assert rc2 == 1
    assert res2["error"]["code"] == "SPATIAL_MISMATCH"
    assert res2["error"]["details"]["reason"] == "SEG_PIXEL_SPACING_MISMATCH"

    # 3. Undefined ReferencedSegmentNumber
    pair3 = _build_synthetic_pair(tmp_path / "seg_undef")
    seg3 = pydicom.dcmread(pair3["seg_file"])
    seg3.PerFrameFunctionalGroupsSequence[0].SegmentIdentificationSequence[0].ReferencedSegmentNumber = 99
    pydicom.dcmwrite(pair3["seg_file"], seg3, enforce_file_format=True)
    res3, _, rc3 = _run_cli(["--ct-dir", str(pair3["ct_dir"]), "--seg-file", str(pair3["seg_file"])])
    assert rc3 == 1
    assert res3["error"]["code"] == "INVALID_ARGUMENT"
    assert res3["error"]["details"]["reason"] == "UNDEFINED_SEGMENT_NUMBER"


def test_rejects_fractional_labelmap_compressed_ts_and_enhanced_multiframe_ct(tmp_path: pathlib.Path) -> None:
    # 1. FRACTIONAL SEG -> UNSUPPORTED_FORMAT
    pair1 = _build_synthetic_pair(tmp_path / "fractional")
    seg1 = pydicom.dcmread(pair1["seg_file"])
    seg1.SegmentationType = "FRACTIONAL"
    pydicom.dcmwrite(pair1["seg_file"], seg1, enforce_file_format=True)
    res1, _, rc1 = _run_cli(["--ct-dir", str(pair1["ct_dir"]), "--seg-file", str(pair1["seg_file"])])
    assert rc1 == 1
    assert res1["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert res1["error"]["details"]["reason"] == "UNSUPPORTED_SEGMENTATION_TYPE"

    # 2. LABELMAP SEG -> UNSUPPORTED_FORMAT
    pair2 = _build_synthetic_pair(tmp_path / "labelmap")
    seg2 = pydicom.dcmread(pair2["seg_file"])
    seg2.SegmentationType = "LABELMAP"
    pydicom.dcmwrite(pair2["seg_file"], seg2, enforce_file_format=True)
    res2, _, rc2 = _run_cli(["--ct-dir", str(pair2["ct_dir"]), "--seg-file", str(pair2["seg_file"])])
    assert rc2 == 1
    assert res2["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert res2["error"]["details"]["reason"] == "UNSUPPORTED_SEGMENTATION_TYPE"

    # 3. Unsupported compressed TransferSyntaxUID (JPEG 2000 Lossless 1.2.840.10008.1.2.4.90) on CT
    pair3 = _build_synthetic_pair(tmp_path / "compressed_ct")
    p3 = pair3["ct_dir"] / "slice_000.dcm"
    ds3 = pydicom.dcmread(p3)
    ds3.file_meta.TransferSyntaxUID = UID("1.2.840.10008.1.2.4.90")
    ds3.PixelData = encapsulate([b"\x00\x01\x02\x03"])
    ds3["PixelData"].is_undefined_length = True
    pydicom.dcmwrite(p3, ds3, enforce_file_format=True)
    res3, _, rc3 = _run_cli(["--ct-dir", str(pair3["ct_dir"]), "--seg-file", str(pair3["seg_file"])])
    assert rc3 == 1
    assert res3["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert res3["error"]["details"]["reason"] == "UNSUPPORTED_TRANSFER_SYNTAX"

    # 4. Unsupported compressed TransferSyntaxUID on SEG
    pair4 = _build_synthetic_pair(tmp_path / "compressed_seg")
    seg4 = pydicom.dcmread(pair4["seg_file"])
    seg4.file_meta.TransferSyntaxUID = UID("1.2.840.10008.1.2.4.50")
    seg4.PixelData = encapsulate([b"\x00\x01\x02\x03"])
    seg4["PixelData"].is_undefined_length = True
    pydicom.dcmwrite(pair4["seg_file"], seg4, enforce_file_format=True)
    res4, _, rc4 = _run_cli(["--ct-dir", str(pair4["ct_dir"]), "--seg-file", str(pair4["seg_file"])])
    assert rc4 == 1
    assert res4["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert res4["error"]["details"]["reason"] == "UNSUPPORTED_TRANSFER_SYNTAX"

    # 5. Enhanced multi-frame CT -> UNSUPPORTED_FORMAT
    pair5 = _build_synthetic_pair(tmp_path / "multiframe_ct")
    p5 = pair5["ct_dir"] / "slice_000.dcm"
    ds5 = pydicom.dcmread(p5)
    ds5.NumberOfFrames = 6
    ds5.SOPClassUID = UID("1.2.840.10008.5.1.4.1.1.2.1")
    ds5.file_meta.MediaStorageSOPClassUID = ds5.SOPClassUID
    pydicom.dcmwrite(p5, ds5, enforce_file_format=True)
    res5, _, rc5 = _run_cli(["--ct-dir", str(pair5["ct_dir"]), "--seg-file", str(pair5["seg_file"])])
    assert rc5 == 1
    assert res5["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert res5["error"]["details"]["reason"] == "UNSUPPORTED_MULTIFRAME_CT"


def test_canonical_logical_mask_digest_non_byte_aligned_width() -> None:
    mask_a = np.zeros((3, 5, 13), dtype=np.uint8)
    mask_a[1, 2, 12] = 1
    mask_b = np.zeros((3, 5, 13), dtype=np.uint8)
    mask_b[1, 2, 12] = 255  # any non-zero value represents binary 1

    sha_a = compute_canonical_logical_mask_sha256(mask_a)
    sha_b = compute_canonical_logical_mask_sha256(mask_b)
    assert sha_a == sha_b
    assert len(sha_a) == 64

    mask_c = mask_a.copy()
    mask_c[1, 2, 11] = 1
    assert compute_canonical_logical_mask_sha256(mask_c) != sha_a


def test_env_allowed_root_cannot_be_widened_by_request_and_cli_enforces_report_landmarks(
    tmp_path: pathlib.Path,
) -> None:
    sandbox = tmp_path / "sandbox"
    outside = tmp_path / "outside"
    sandbox.mkdir()
    outside.mkdir()

    inside_pair = _build_synthetic_pair(sandbox / "case_in")
    outside_pair = _build_synthetic_pair(outside / "case_out")

    # 1. Worker with MS_WORKER_ALLOWED_ROOT=sandbox rejects outside case even when request passes wider allowedRoot=tmp_path
    responses, stderr, rc = _run_worker(
        [
            {
                "schemaVersion": 1,
                "id": "widen-attempt",
                "type": "operation",
                "operation": "dicom.decodePair",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(outside_pair["ct_dir"]),
                    "segFile": str(outside_pair["seg_file"]),
                    "allowedRoot": str(tmp_path),  # wider than MS_WORKER_ALLOWED_ROOT!
                },
            },
            {
                "schemaVersion": 1,
                "id": "narrow-allowed",
                "type": "operation",
                "operation": "dicom.decodePair",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(inside_pair["ct_dir"]),
                    "segFile": str(inside_pair["seg_file"]),
                    "allowedRoot": str(sandbox / "case_in"),  # strictly narrower: allowed
                },
            },
            {"id": "bye", "type": "shutdown"},
        ],
        extra_env={"MS_WORKER_ALLOWED_ROOT": str(sandbox)},
    )
    assert rc == 0, stderr
    assert responses[0]["ok"] is False
    assert responses[0]["error"]["code"] == "PERMISSION_DENIED"
    assert responses[0]["error"]["details"]["boundary"] == "MS_WORKER_ALLOWED_ROOT"
    assert responses[1]["ok"] is True

    # 2. CLI enforces --allowed-root on --report (refuses to write outside root) and --landmarks
    escaped_report = outside / "escaped_report.json"
    res_rep, _, rc_rep = _run_cli(
        [
            "--ct-dir",
            str(inside_pair["ct_dir"]),
            "--seg-file",
            str(inside_pair["seg_file"]),
            "--allowed-root",
            str(sandbox),
            "--report",
            str(escaped_report),
        ]
    )
    assert rc_rep == 1
    assert res_rep["error"]["code"] == "PERMISSION_DENIED"
    assert res_rep["error"]["details"]["field"] == "report"
    assert not escaped_report.exists()

    escaped_landmarks = outside / "escaped_landmarks.json"
    escaped_landmarks.write_text(json.dumps([{"id": "p0", "voxelXYZ": [0, 0, 0]}]), encoding="utf-8")
    res_lm, _, rc_lm = _run_cli(
        [
            "--ct-dir",
            str(inside_pair["ct_dir"]),
            "--seg-file",
            str(inside_pair["seg_file"]),
            "--allowed-root",
            str(sandbox),
            "--landmarks",
            str(escaped_landmarks),
        ]
    )
    assert rc_lm == 1
    assert res_lm["error"]["code"] == "PERMISSION_DENIED"
    assert res_lm["error"]["details"]["field"] == "landmarks"


def test_rejects_ambiguous_multi_source_image_sequence_references(tmp_path: pathlib.Path) -> None:
    # 1. Two distinct ReferencedSOPInstanceUID items inside SourceImageSequence of one frame
    pair1 = _build_synthetic_pair(tmp_path / "ambig_src")
    seg1 = pydicom.dcmread(pair1["seg_file"])
    other_sop = pair1["ct_slices"][5]["sop"]
    extra_src = Dataset()
    extra_src.ReferencedSOPClassUID = CTImageStorage
    extra_src.ReferencedSOPInstanceUID = UID(other_sop)
    seg1.PerFrameFunctionalGroupsSequence[0].DerivationImageSequence[0].SourceImageSequence.append(extra_src)
    pydicom.dcmwrite(pair1["seg_file"], seg1, enforce_file_format=True)

    res1, _, rc1 = _run_cli(["--ct-dir", str(pair1["ct_dir"]), "--seg-file", str(pair1["seg_file"])])
    assert rc1 == 1
    assert res1["error"]["code"] == "SPATIAL_MISMATCH"
    assert res1["error"]["details"]["reason"] == "AMBIGUOUS_SOURCE_SOP_REFERENCE"
    assert len(res1["error"]["details"]["referencedSopInstanceUids"]) == 2

    # 2. Two DerivationImageSequence items pointing to distinct CT SOPInstanceUIDs
    pair2 = _build_synthetic_pair(tmp_path / "ambig_deriv")
    seg2 = pydicom.dcmread(pair2["seg_file"])
    extra_src2 = Dataset()
    extra_src2.ReferencedSOPClassUID = CTImageStorage
    extra_src2.ReferencedSOPInstanceUID = UID(pair2["ct_slices"][5]["sop"])
    extra_deriv = Dataset()
    extra_deriv.SourceImageSequence = Sequence([extra_src2])
    seg2.PerFrameFunctionalGroupsSequence[0].DerivationImageSequence.append(extra_deriv)
    pydicom.dcmwrite(pair2["seg_file"], seg2, enforce_file_format=True)

    res2, _, rc2 = _run_cli(["--ct-dir", str(pair2["ct_dir"]), "--seg-file", str(pair2["seg_file"])])
    assert rc2 == 1
    assert res2["error"]["code"] == "SPATIAL_MISMATCH"
    assert res2["error"]["details"]["reason"] == "AMBIGUOUS_SOURCE_SOP_REFERENCE"


def test_enforces_sample_voxels_max_256_cap_and_strict_probe_verify_imports_bool(
    tmp_path: pathlib.Path,
) -> None:
    pair = _build_synthetic_pair(tmp_path / "cap_case")
    too_many_samples = [{"id": f"s{i}", "voxelXYZ": [0, 0, 0]} for i in range(257)]

    # 1. Worker rejects 257 sampleVoxels with INVALID_ARGUMENT and non-bool verifyImports with INVALID_ARGUMENT
    responses, stderr, rc = _run_worker(
        [
            {
                "schemaVersion": 1,
                "id": "cap-257",
                "type": "operation",
                "operation": "dicom.decodePair",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(pair["ct_dir"]),
                    "segFile": str(pair["seg_file"]),
                    "sampleVoxels": too_many_samples,
                },
            },
            {
                "schemaVersion": 1,
                "id": "bad-probe-str",
                "type": "probe",
                "verifyImports": "true",
            },
            {
                "schemaVersion": 1,
                "id": "bad-probe-int",
                "type": "probe",
                "verifyImports": 1,
            },
            {"id": "bye", "type": "shutdown"},
        ]
    )
    assert rc == 0, stderr
    assert responses[0]["ok"] is False
    assert responses[0]["error"]["code"] == "INVALID_ARGUMENT"
    assert responses[0]["error"]["details"]["maxSampleVoxels"] == 256
    assert responses[0]["error"]["details"]["actualCount"] == 257
    assert responses[1]["ok"] is False
    assert responses[1]["error"]["code"] == "INVALID_ARGUMENT"
    assert responses[2]["ok"] is False
    assert responses[2]["error"]["code"] == "INVALID_ARGUMENT"

    # 2. CLI also enforces the 256-entry cap on --landmarks
    lm_path = tmp_path / "too_many_landmarks.json"
    lm_path.write_text(json.dumps(too_many_samples), encoding="utf-8")
    res_cli, _, rc_cli = _run_cli(
        [
            "--ct-dir",
            str(pair["ct_dir"]),
            "--seg-file",
            str(pair["seg_file"]),
            "--landmarks",
            str(lm_path),
        ]
    )
    assert rc_cli == 1
    assert res_cli["error"]["code"] == "INVALID_ARGUMENT"
    assert res_cli["error"]["details"]["maxSampleVoxels"] == 256


def test_worker_dicom_decode_ct_series_shuffled_parity_progress_and_sandbox(
    tmp_path: pathlib.Path,
) -> None:
    """Offline stdio JSONL worker tests for standalone `dicom.decodeCtSeries` (MS-12)."""
    orig_dir = tmp_path / "ct_orig"
    shuf_dir = tmp_path / "ct_shuf"
    out_orig = tmp_path / "out_orig"
    out_shuf = tmp_path / "out_shuf"
    orig_dir.mkdir()
    shuf_dir.mkdir()

    nz, ny, nx = 6, 16, 20
    dz = 1.5
    slices_meta = []
    for z in range(nz):
        sop_uid = f"1.2.826.0.1.3680043.8.498.5500.{z + 1}"
        # Per-slice varying RescaleIntercept to prove per-slice rescale traceability
        ds = _make_ct_slice(
            z_index=z,
            sop_uid=sop_uid,
            ipp=(-10.0, -20.0, -100.0 + z * dz),
            rows=ny,
            cols=nx,
            instance_number=100 - z,  # descending InstanceNumber vs +Z
            rescale_slope=1.0,
            rescale_intercept=-1024.0 + (z % 2) * 24.0,
            slice_thickness=2.5,  # differs from true physical dz=1.5
        )
        orig_path = orig_dir / f"slice_{z:03d}.dcm"
        pydicom.dcmwrite(orig_path, ds, enforce_file_format=True)
        slices_meta.append((z, sop_uid, orig_path.read_bytes()))

    rng = random.Random(20261215)
    shuffled = list(slices_meta)
    rng.shuffle(shuffled)
    for idx, (_z, _sop, raw) in enumerate(shuffled):
        (shuf_dir / f"rand_{idx:03d}.dcm").write_bytes(raw)

    responses, stderr, rc = _run_worker(
        [
            {
                "schemaVersion": 1,
                "id": "ct-orig",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(orig_dir),
                    "outputDir": str(out_orig),
                    "allowedInputRoot": str(orig_dir),
                    "allowedOutputRoot": str(out_orig),
                },
            },
            {
                "schemaVersion": 1,
                "id": "ct-shuf",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(shuf_dir),
                    "outputDir": str(out_shuf),
                    "allowedInputRoot": str(shuf_dir),
                    "allowedOutputRoot": str(out_shuf),
                },
            },
            {
                "schemaVersion": 1,
                "id": "ct-escape-in",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(orig_dir),
                    "outputDir": str(out_orig),
                    "allowedInputRoot": str(shuf_dir),
                    "allowedOutputRoot": str(out_orig),
                },
            },
            {
                "schemaVersion": 1,
                "id": "ct-escape-out",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {
                    "schemaVersion": 1,
                    "ctDir": str(orig_dir),
                    "outputDir": str(out_shuf),
                    "allowedInputRoot": str(orig_dir),
                    "allowedOutputRoot": str(out_orig),
                },
            },
            {"id": "bye", "type": "shutdown"},
        ],
        extra_env={"MS_WORKER_ALLOWED_ROOT": str(tmp_path)},
    )
    assert rc == 0, stderr
    assert "dicom.decodeCtSeries" in stderr

    by_id: dict[str, list[dict[str, Any]]] = {}
    for msg in responses:
        by_id.setdefault(str(msg.get("id")), []).append(msg)

    orig_msgs = by_id["ct-orig"]
    shuf_msgs = by_id["ct-shuf"]
    assert any(m.get("type") == "progress" for m in orig_msgs)
    orig_res = [m for m in orig_msgs if m.get("type") != "progress"][-1]
    shuf_res = [m for m in shuf_msgs if m.get("type") != "progress"][-1]
    assert orig_res["ok"] is True
    assert shuf_res["ok"] is True

    d_orig = orig_res["result"]
    d_shuf = shuf_res["result"]
    assert d_orig["stagedBinaryFileName"] == "ct.int16.bin"
    assert d_orig["ctRawBinarySha256"] == d_shuf["ctRawBinarySha256"]
    assert d_orig["sourceSeriesDigestSha256"] == d_shuf["sourceSeriesDigestSha256"]
    assert d_orig["regularGrid"] == d_shuf["regularGrid"]
    assert d_orig["arrayDescriptor"] == d_shuf["arrayDescriptor"]
    assert d_orig["physicalSliceSpacingMm"] == 1.5
    assert d_orig["sliceThicknessTagMm"] == 2.5
    assert d_orig["instanceNumberOrderRelativeToNormal"] == "descending"
    assert d_orig["rescaleUniform"] is False
    assert (out_orig / "ct.int16.bin").read_bytes() == (out_shuf / "ct.int16.bin").read_bytes()
    assert len(d_shuf["slices"]) == nz
    for z in range(nz):
        assert d_shuf["slices"][z]["zIndex"] == z
        assert d_shuf["slices"][z]["sopInstanceUid"] == d_orig["slices"][z]["sopInstanceUid"]
        assert d_shuf["slices"][z]["rescaleIntercept"] == -1024.0 + (z % 2) * 24.0
        assert d_shuf["slices"][z]["sourceFileName"].startswith("rand_")

    # Sandbox boundary rejections
    esc_in = [m for m in by_id["ct-escape-in"] if m.get("type") != "progress"][-1]
    esc_out = [m for m in by_id["ct-escape-out"] if m.get("type") != "progress"][-1]
    assert esc_in["ok"] is False and esc_in["error"]["code"] == "PERMISSION_DENIED"
    assert esc_out["ok"] is False and esc_out["error"]["code"] == "PERMISSION_DENIED"


def test_worker_dicom_decode_ct_series_negative_cases(tmp_path: pathlib.Path) -> None:
    """Verify dicom.decodeCtSeries explicitly rejects bad geometry, unsupported formats, and non-DICOM."""
    out_dir = tmp_path / "out"

    # 1. Missing slice gap
    gap_dir = tmp_path / "gap_ct"
    gap_dir.mkdir()
    for z in (0, 1, 3, 4):
        ds = _make_ct_slice(z_index=z, sop_uid=f"1.2.826.0.1.3680043.8.498.6100.{z}", ipp=(0.0, 0.0, z * 1.5))
        pydicom.dcmwrite(gap_dir / f"s{z}.dcm", ds, enforce_file_format=True)

    # 2. Non-DICOM garbage file
    bad_dir = tmp_path / "bad_ct"
    bad_dir.mkdir()
    (bad_dir / "a.dcm").write_bytes(b"not a dicom file")
    (bad_dir / "b.dcm").write_bytes(b"also not dicom")

    # 3. Non-CT modality (MR)
    mr_dir = tmp_path / "mr_ct"
    mr_dir.mkdir()
    for z in (0, 1):
        ds = _make_ct_slice(z_index=z, sop_uid=f"1.2.826.0.1.3680043.8.498.6200.{z}", ipp=(0.0, 0.0, z * 1.5))
        ds.Modality = "MR"
        pydicom.dcmwrite(mr_dir / f"m{z}.dcm", ds, enforce_file_format=True)

    # 4. Compressed TransferSyntaxUID (JPEG2000)
    comp_dir = tmp_path / "comp_ct"
    comp_dir.mkdir()
    for z in (0, 1):
        ds = _make_ct_slice(
            z_index=z,
            sop_uid=f"1.2.826.0.1.3680043.8.498.6300.{z}",
            ipp=(0.0, 0.0, z * 1.5),
            transfer_syntax_uid="1.2.840.10008.1.2.4.90",
        )
        ds.PixelData = encapsulate([b"\x00\x01\x02\x03"])
        pydicom.dcmwrite(comp_dir / f"c{z}.dcm", ds, enforce_file_format=True)

    responses, stderr, rc = _run_worker(
        [
            {
                "schemaVersion": 1,
                "id": "gap",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {"schemaVersion": 1, "ctDir": str(gap_dir), "outputDir": str(out_dir)},
            },
            {
                "schemaVersion": 1,
                "id": "bad",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {"schemaVersion": 1, "ctDir": str(bad_dir), "outputDir": str(out_dir)},
            },
            {
                "schemaVersion": 1,
                "id": "mr",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {"schemaVersion": 1, "ctDir": str(mr_dir), "outputDir": str(out_dir)},
            },
            {
                "schemaVersion": 1,
                "id": "comp",
                "type": "operation",
                "operation": "dicom.decodeCtSeries",
                "payload": {"schemaVersion": 1, "ctDir": str(comp_dir), "outputDir": str(out_dir)},
            },
            {"id": "bye", "type": "shutdown"},
        ]
    )
    assert rc == 0, stderr
    final = {m["id"]: m for m in responses if m.get("type") != "progress"}
    assert final["gap"]["ok"] is False
    assert final["gap"]["error"]["code"] == "SPATIAL_MISMATCH"
    assert final["gap"]["error"]["details"]["reason"] == "MISSING_SLICE_GAP"
    assert final["bad"]["ok"] is False
    assert final["bad"]["error"]["code"] == "INVALID_ARGUMENT"
    assert final["mr"]["ok"] is False
    assert final["mr"]["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert final["mr"]["error"]["details"]["reason"] == "UNSUPPORTED_MODALITY"
    assert final["comp"]["ok"] is False
    assert final["comp"]["error"]["code"] == "UNSUPPORTED_FORMAT"
    assert final["comp"]["error"]["details"]["reason"] == "UNSUPPORTED_TRANSFER_SYNTAX"
