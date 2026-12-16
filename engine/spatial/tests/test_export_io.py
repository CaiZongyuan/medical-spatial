"""Unit and real-data round-trip tests for MS-52 export engine (export_io.py)."""

from __future__ import annotations

import json
import pathlib
import re
from typing import Any

import numpy as np
import pydicom
import pytest
import SimpleITK as sitk
import vtk

from medical_spatial_engine.dicom_decode import decode_ct_series
from medical_spatial_engine.export_io import (
    EXPORT_MESH_FORMAT_ID,
    EXPORT_NIFTI_FORMAT_ID,
    EXPORT_SEG_FORMAT_ID,
    ExportIoError,
    export_dicom_seg,
    export_formal_mesh,
    export_nifti_segmentation,
)
from medical_spatial_engine.mask_codec import encode_mask_checkpoint
from medical_spatial_engine.nifti_io import inspect_nifti_header
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
    import_binary_seg_for_ct,
)
from medical_spatial_engine.surface_reconstruct import run_spatial_reconstruct_operation

LOCAL_PATH_PATTERNS = [
    re.compile(r"[A-Za-z]:\\"),
    re.compile(r"/Users/"),
    re.compile(r"/home/"),
]


def _assert_no_local_paths(obj: Any) -> None:
    if isinstance(obj, str):
        for pat in LOCAL_PATH_PATTERNS:
            assert not pat.search(obj), f"Leaked local filesystem path in: {obj!r}"
    elif isinstance(obj, list):
        for item in obj:
            _assert_no_local_paths(item)
    elif isinstance(obj, dict):
        for val in obj.values():
            _assert_no_local_paths(val)


def _make_grid(
    dims: tuple[int, int, int] = (16, 14, 8),
    spacing: tuple[float, float, float] = (0.75, 0.85, 1.5),
    origin: tuple[float, float, float] = (-50.0, -40.0, 100.0),
    *,
    shear_xy: float = 0.0,
    dicom_for_uid: str | None = "2.25.10000000000000000000000000001",
) -> dict[str, Any]:
    nx, ny, nz = dims
    sx, sy, sz = spacing
    ox, oy, oz = origin
    spatial: dict[str, Any] = {
        "kind": "patient",
        "frameId": "frame-ms52-test",
        "coordinateSystem": "LPS",
        "unit": "mm",
    }
    if dicom_for_uid:
        spatial["dicomFrameOfReferenceUID"] = dicom_for_uid
    return {
        "schemaVersion": 1,
        "spatial": spatial,
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [
            sx, shear_xy, 0.0, ox,
            0.0, sy, 0.0, oy,
            0.0, 0.0, sz, oz,
            0.0, 0.0, 0.0, 1.0,
        ],
        "storageOrder": "x-fastest",
        "dtype": "int16",
    }


def _make_target_ct(grid: dict[str, Any]) -> dict[str, Any]:
    nx, ny, nz = grid["dimensionsXYZ"]
    v2w = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    slices = []
    for z in range(nz):
        ipp = (v2w @ np.array([0.0, 0.0, float(z), 1.0]))[:3].tolist()
        slices.append(
            {
                "zIndex": z,
                "sopInstanceUid": f"2.25.20000000000000000000000000{z:04d}",
                "instanceNumber": z + 1,
                "imagePositionPatient": ipp,
            }
        )
    return {
        "studyInstanceUid": "2.25.30000000000000000000000000001",
        "seriesInstanceUid": "2.25.30000000000000000000000000002",
        "frameOfReferenceUid": grid["spatial"]["dicomFrameOfReferenceUID"],
        "regularGrid": grid,
        "slices": slices,
    }


def _encode_segment_input(
    *,
    mask_zyx: np.ndarray,
    grid: dict[str, Any],
    segment_id: str,
    segment_number: int,
    label: str,
    ckpt_dir: pathlib.Path,
    color_rgb: list[int] | None = None,
) -> dict[str, Any]:
    v2w = np.array(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    voxel_vol_mm3 = abs(float(np.linalg.det(v2w[:3, :3])))
    ckpt_path = ckpt_dir / f"{segment_id}.ckpt.bin"
    manifest, payload_bytes = encode_mask_checkpoint(
        mask_zyx,
        reference_grid=grid,
        segment_number=segment_number,
        segment_label=label,
    )
    if payload_bytes:
        ckpt_path.write_bytes(payload_bytes)
        payload_path_str: str | None = str(ckpt_path)
    else:
        payload_path_str = None

    slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask_zyx)
    obj_sha = compute_object_digest_sha256(
        regular_grid=grid,
        segment_id=segment_id,
        segment_number=segment_number,
        label=label,
        category=None,
        prop_type=None,
        slice_digests=slice_digests,
    )
    vc = int(np.count_nonzero(mask_zyx))
    vol_mm3 = vc * voxel_vol_mm3
    entry: dict[str, Any] = {
        "segmentId": segment_id,
        "segmentNumber": segment_number,
        "label": label,
        "voxelCount": vc,
        "volumeMm3": vol_mm3,
        "volumeMl": vol_mm3 / 1000.0,
        "bboxIjk": manifest["bboxXYZ"],
        "logicalMaskSha256": logical_sha,
        "objectDigestSha256": obj_sha,
        "checkpointPayloadPath": payload_path_str,
        "checkpointManifest": manifest,
    }
    if color_rgb is not None:
        entry["colorRgb"] = color_rgb
    return entry


def _base_metadata(seg_rev: int = 2) -> dict[str, Any]:
    return {
        "sourceSegmentation": {
            "ref": {"id": "seg-test", "revision": seg_rev},
            "name": "Test Liver Segmentation",
            "sourceFormat": "dicom-seg",
            "contentSha256": "a" * 64,
            "contentDigestSha256": "b" * 64,
            "segmentationLogicalDigestSha256": "c" * 64,
        },
        "sourceVolume": {
            "ref": {"id": "vol-test", "revision": 1},
            "sourceFormat": "dicom-ct",
            "studyInstanceUid": "2.25.30000000000000000000000000001",
            "seriesInstanceUid": "2.25.30000000000000000000000000002",
            "frameOfReferenceUid": "2.25.10000000000000000000000000001",
            "intensityUnit": "HU",
        },
        "approvalStatus": {
            "status": "approved",
            "approvedHead": {"id": "seg-test", "revision": seg_rev},
            "isPinnedRevisionApproved": True,
            "isHistorical": False,
            "latestRevision": seg_rev,
            "reviewSummary": {
                "status": "approved",
                "reviewId": "rev-001",
                "submittedAt": "2026-12-16T00:00:00.000Z",
                "decidedAt": "2026-12-16T00:05:00.000Z",
            },
        },
        "nonClinicalNotice": "Research use only. Not cleared for clinical diagnosis.",
        "provenance": {
            "operationId": "export.nifti",
            "operationVersion": "1.0.0",
            "engineVersion": "0.1.0",
            "parametersHash": "d" * 64,
            "actorId": "researcher-1",
            "exportedAt": "2026-12-16T00:10:00.000Z",
            "sourceProvenance": {
                "operationId": "segmentation.import",
                "operationVersion": "1.0.0",
                "engineVersion": "0.1.0",
                "parametersHash": "e" * 64,
                "actorId": "researcher-1",
                "createdAt": "2026-12-15T23:00:00.000Z",
            },
        },
    }


def test_export_nifti_overlapping_sparse_empty_boundary_and_sitk_roundtrip(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((16, 14, 8))
    nx, ny, nz = grid["dimensionsXYZ"]
    ckpt_dir = tmp_path / "ckpts"
    ckpt_dir.mkdir()
    out_dir = tmp_path / "out-nifti"
    out_dir.mkdir()

    # Segment 1: boundary-touching (x=0, z=0 and z=7), sparse slices (only z=0, 2, 5, 7)
    mask1 = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask1[0, 0:4, 0:5] = 1
    mask1[2, 3:9, 4:11] = 1
    mask1[5, 4:10, 5:12] = 1
    mask1[7, 10:14, 12:16] = 1

    # Segment 2: overlaps Segment 1 on z=2 and z=5!
    mask2 = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask2[2, 5:8, 6:10] = 1
    mask2[5, 6:12, 8:14] = 1

    # Segment 3: completely empty (0 voxels)
    mask3 = np.zeros((nz, ny, nx), dtype=np.uint8)

    overlap_voxels = int(np.count_nonzero((mask1 > 0) & (mask2 > 0)))
    assert overlap_voxels > 0

    seg_inputs = [
        _encode_segment_input(
            mask_zyx=mask1, grid=grid, segment_id="seg-1-liver", segment_number=1, label="Liver", ckpt_dir=ckpt_dir, color_rgb=[220, 80, 60]
        ),
        _encode_segment_input(
            mask_zyx=mask2, grid=grid, segment_id="seg-2-tumor", segment_number=2, label="Tumor_1", ckpt_dir=ckpt_dir, color_rgb=[80, 190, 90]
        ),
        _encode_segment_input(
            mask_zyx=mask3, grid=grid, segment_id="seg-3-empty", segment_number=3, label="Empty_ROI", ckpt_dir=ckpt_dir
        ),
    ]

    meta = _base_metadata()
    res = export_nifti_segmentation(
        {
            "schemaVersion": 1,
            "exportId": "exp-nifti-test1",
            "grid": grid,
            "compression": "gzip",
            "niftiVersion": "nifti-1",
            **meta,
            "segments": seg_inputs,
            "overlapSummary": [
                {
                    "segmentIds": ["seg-1-liver", "seg-2-tumor"],
                    "segmentNumbers": [1, 2],
                    "segmentLabels": ["Liver", "Tumor_1"],
                    "overlapVoxelCount": overlap_voxels,
                    "overlapVolumeMm3": overlap_voxels * 0.75 * 0.85 * 1.5,
                    "overlapVolumeMl": (overlap_voxels * 0.75 * 0.85 * 1.5) / 1000.0,
                    "relation": "partial-overlap",
                }
            ],
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )

    _assert_no_local_paths(res)
    assert res["manifest"]["format"] == EXPORT_NIFTI_FORMAT_ID
    assert res["spatial"]["qformCode"] == 1
    assert res["spatial"]["sformCode"] == 1
    assert res["spatial"]["hasShear"] is False
    assert len(res["manifest"]["segments"]) == 3

    expected_masks = {
        "seg-1-liver": mask1,
        "seg-2-tumor": mask2,
        "seg-3-empty": mask3,
    }
    for seg_rec in res["manifest"]["segments"]:
        nii_path = out_dir / seg_rec["fileName"]
        assert nii_path.is_file()
        assert seg_rec["verifiedXorVoxels"] == 0
        # Independent SimpleITK readback
        img = sitk.ReadImage(str(nii_path))
        arr = sitk.GetArrayFromImage(img)
        exp = expected_masks[seg_rec["segmentId"]]
        assert arr.shape == exp.shape
        assert int(np.count_nonzero((arr > 0) != (exp > 0))) == 0
        assert int(np.count_nonzero(arr > 0)) == int(np.count_nonzero(exp > 0))
        assert np.allclose(img.GetOrigin(), (-50.0, -40.0, 100.0), atol=1e-4)
        assert np.allclose(img.GetSpacing(), (0.75, 0.85, 1.5), atol=1e-4)

        # Independent pure-Python NIfTI header verification
        hdr = inspect_nifti_header(nii_path, reference_grid=grid, allowed_input_root=str(out_dir))
        assert hdr["valid"] is True
        assert hdr["gridAlignmentMaxCornerDeltaMm"] < 1e-3

    # Verify empty object metadata explicitly
    empty_entry = next(s for s in res["manifest"]["segments"] if s["segmentId"] == "seg-3-empty")
    assert empty_entry["empty"] is True
    assert empty_entry["voxelCount"] == 0
    assert empty_entry["nonEmptySlices"] == []

    # Verify sparse slices preserved
    liver_entry = next(s for s in res["manifest"]["segments"] if s["segmentId"] == "seg-1-liver")
    assert liver_entry["nonEmptySlices"] == [0, 2, 5, 7]


def test_export_nifti_sheared_affine_omits_qform_cleanly_for_nifti1_and_nifti2(
    tmp_path: pathlib.Path,
) -> None:
    sheared_grid = _make_grid((10, 10, 4), shear_xy=0.25)
    nx, ny, nz = sheared_grid["dimensionsXYZ"]
    ckpt_dir = tmp_path / "ckpts"
    ckpt_dir.mkdir()

    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[1:3, 2:7, 3:8] = 1
    seg_in = _encode_segment_input(
        mask_zyx=mask, grid=sheared_grid, segment_id="seg-1-oblique", segment_number=1, label="Oblique", ckpt_dir=ckpt_dir
    )
    meta = _base_metadata()

    for version, compression, expected_ext in (
        ("nifti-1", "gzip", ".nii.gz"),
        ("nifti-2", "none", ".nii"),
    ):
        out_dir = tmp_path / f"out-sheared-{version}"
        out_dir.mkdir()
        res = export_nifti_segmentation(
            {
                "schemaVersion": 1,
                "exportId": f"exp-{version}-sheared",
                "grid": sheared_grid,
                "compression": compression,
                "niftiVersion": version,
                **meta,
                "segments": [seg_in],
                "overlapSummary": [],
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
            }
        )
        _assert_no_local_paths(res)
        assert res["spatial"]["hasShear"] is True
        assert res["spatial"]["qformCode"] == 0
        assert res["spatial"]["sformCode"] == 1
        assert res["spatial"]["qformOmittedDueToShear"] is True
        assert res["manifest"]["segments"][0]["verifiedXorVoxels"] == 0
        nii_file = out_dir / res["manifest"]["segments"][0]["fileName"]
        assert nii_file.name.endswith(expected_ext)
        hdr = inspect_nifti_header(nii_file, reference_grid=sheared_grid, allowed_input_root=str(out_dir))
        assert hdr["valid"] is True
        assert hdr["calibration"]["formatVersion"] == version
        assert hdr["calibration"]["selectedTransform"] == "sform"
        assert hdr["gridAlignmentMaxCornerDeltaMm"] < 1e-3


def test_export_dicom_seg_overlapping_sparse_empty_and_roundtrip_reimport(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((16, 14, 8))
    target_ct = _make_target_ct(grid)
    nx, ny, nz = grid["dimensionsXYZ"]
    ckpt_dir = tmp_path / "ckpts"
    ckpt_dir.mkdir()
    out_dir = tmp_path / "out-seg"
    out_dir.mkdir()
    reimport_dir = tmp_path / "reimport-seg"
    reimport_dir.mkdir()

    mask1 = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask1[0, 0:4, 0:5] = 1
    mask1[3, 2:10, 3:13] = 1
    mask1[7, 8:14, 10:16] = 1

    mask2 = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask2[3, 4:8, 5:10] = 1  # full overlap with mask1 on z=3

    mask3 = np.zeros((nz, ny, nx), dtype=np.uint8)  # empty object

    seg_inputs = [
        _encode_segment_input(
            mask_zyx=mask1, grid=grid, segment_id="seg-1-liver", segment_number=1, label="Liver", ckpt_dir=ckpt_dir, color_rgb=[220, 90, 70]
        ),
        _encode_segment_input(
            mask_zyx=mask2, grid=grid, segment_id="seg-2-tumor", segment_number=2, label="Tumor_1", ckpt_dir=ckpt_dir, color_rgb=[70, 180, 110]
        ),
        _encode_segment_input(
            mask_zyx=mask3, grid=grid, segment_id="seg-3-empty", segment_number=3, label="Empty_ROI", ckpt_dir=ckpt_dir
        ),
    ]
    meta = _base_metadata()
    meta["provenance"]["operationId"] = "export.seg"
    res = export_dicom_seg(
        {
            "schemaVersion": 1,
            "exportId": "exp-seg-test1",
            "targetCt": target_ct,
            "omitEmptyFrames": True,
            **meta,
            "segments": seg_inputs,
            "overlapSummary": [],
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )

    _assert_no_local_paths(res)
    assert res["manifest"]["format"] == EXPORT_SEG_FORMAT_ID
    assert res["manifest"]["dicom"]["numberOfFrames"] == 4  # 3 slices for Liver + 1 for Tumor_1 + 0 for Empty_ROI
    assert res["manifest"]["dicom"]["emptyFallbackFrame"] is False

    dcm_path = out_dir / res["dicomFileName"]
    assert dcm_path.is_file()

    # Independent pydicom readback
    ds = pydicom.dcmread(str(dcm_path), force=False)
    assert str(ds.SOPClassUID) == "1.2.840.10008.5.1.4.1.1.66.4"
    assert str(ds.SegmentationType) == "BINARY"
    assert int(ds.BitsAllocated) == 1
    assert len(ds.SegmentSequence) == 3

    # Independent round-trip through production DICOM SEG importer (seg_import.py)!
    reimported = import_binary_seg_for_ct(
        seg_file=dcm_path,
        target_ct=target_ct,
        output_dir=reimport_dir,
        allowed_input_root=out_dir,
        allowed_output_root=reimport_dir,
    )
    assert reimported["segmentCount"] == 3
    by_num = {s["segmentNumber"]: s for s in reimported["segments"]}
    assert by_num[1]["voxelCount"] == int(np.count_nonzero(mask1))
    assert by_num[1]["logicalMaskSha256"] == seg_inputs[0]["logicalMaskSha256"]
    assert by_num[2]["voxelCount"] == int(np.count_nonzero(mask2))
    assert by_num[2]["logicalMaskSha256"] == seg_inputs[1]["logicalMaskSha256"]
    assert by_num[3]["voxelCount"] == 0
    assert by_num[3]["logicalMaskSha256"] == seg_inputs[2]["logicalMaskSha256"]
    pair_12 = next(
        ov for ov in reimported["overlapSummary"] if ov["segmentNumbers"] == [1, 2]
    )
    assert pair_12["overlapVoxelCount"] == int(
        np.count_nonzero((mask1 > 0) & (mask2 > 0))
    )


def test_export_dicom_seg_all_empty_fallback_and_shear_rejection(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((12, 10, 4))
    target_ct = _make_target_ct(grid)
    nx, ny, nz = grid["dimensionsXYZ"]
    ckpt_dir = tmp_path / "ckpts"
    ckpt_dir.mkdir()
    out_dir = tmp_path / "out-empty-seg"
    out_dir.mkdir()

    empty_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    seg_in = _encode_segment_input(
        mask_zyx=empty_mask, grid=grid, segment_id="seg-1-empty", segment_number=1, label="EmptyOnly", ckpt_dir=ckpt_dir
    )
    meta = _base_metadata()
    meta["provenance"]["operationId"] = "export.seg"
    res = export_dicom_seg(
        {
            "schemaVersion": 1,
            "exportId": "exp-seg-empty",
            "targetCt": target_ct,
            "omitEmptyFrames": True,
            **meta,
            "segments": [seg_in],
            "overlapSummary": [],
            "outputDir": str(out_dir),
            "allowedInputRoot": str(tmp_path),
            "allowedOutputRoot": str(out_dir),
        }
    )
    assert res["manifest"]["dicom"]["numberOfFrames"] == 1
    assert res["manifest"]["dicom"]["emptyFallbackFrame"] is True
    assert res["manifest"]["segments"][0]["voxelCount"] == 0

    # Sheared grid must be rejected BEFORE writing any DICOM file!
    sheared_grid = _make_grid((12, 10, 4), shear_xy=0.2)
    sheared_ct = _make_target_ct(sheared_grid)
    out_sheared = tmp_path / "out-sheared-seg"
    out_sheared.mkdir()
    with pytest.raises(ExportIoError) as exc_info:
        export_dicom_seg(
            {
                "schemaVersion": 1,
                "exportId": "exp-seg-sheared",
                "targetCt": sheared_ct,
                "omitEmptyFrames": True,
                **meta,
                "segments": [seg_in],
                "overlapSummary": [],
                "outputDir": str(out_sheared),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_sheared),
            }
        )
    assert exc_info.value.code == "SPATIAL_MISMATCH"
    assert list(out_sheared.iterdir()) == []


def test_export_formal_mesh_unsimplified_and_smoothed_decimated_with_vtk_readback(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((20, 20, 12), spacing=(1.0, 1.0, 1.0), origin=(0.0, 0.0, 0.0))
    nx, ny, nz = grid["dimensionsXYZ"]
    ckpt_dir = tmp_path / "ckpts"
    ckpt_dir.mkdir()

    # Solid sphere-like / box phantom
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[2:10, 4:16, 4:16] = 1
    seg_in = _encode_segment_input(
        mask_zyx=mask, grid=grid, segment_id="seg-1-box", segment_number=1, label="Box", ckpt_dir=ckpt_dir
    )

    for case_name, smooth_iters, decimate_red in [
        ("raw", 0, 0.0),
        ("simplified", 15, 0.5),
    ]:
        recon_dir = tmp_path / f"recon-{case_name}"
        recon_dir.mkdir()
        recon = run_spatial_reconstruct_operation(
            {
                "schemaVersion": 1,
                "sourceSegmentation": {"id": "seg-test", "revision": 2},
                "grid": grid,
                "segmentationType": "BINARY",
                "segmentId": "seg-1-box",
                "segmentNumber": 1,
                "label": "Box",
                "checkpointAssetId": "asset-" + "1" * 64,
                "checkpointPayloadPath": seg_in["checkpointPayloadPath"],
                "checkpointManifest": seg_in["checkpointManifest"],
                "sourceLogicalMaskSha256": seg_in["logicalMaskSha256"],
                "meshRole": "formal",
                "smoothingIterations": smooth_iters,
                "smoothingPassBand": 0.1,
                "decimationTargetReduction": decimate_red,
                "includeVtp": True,
                "includeBrowserBinary": False,
                "outputDir": str(recon_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(recon_dir),
            }
        )

        out_dir = tmp_path / f"export-mesh-{case_name}"
        out_dir.mkdir()
        meta = _base_metadata()
        meta["provenance"]["operationId"] = "export.mesh"
        res = export_formal_mesh(
            {
                "schemaVersion": 1,
                "exportId": f"exp-mesh-{case_name}",
                "sourceMesh": {
                    "ref": {"id": "mesh-test", "revision": 1},
                    "name": f"Box Surface ({case_name})",
                    "meshRole": "formal",
                    "contentSha256": "1" * 64,
                    "surfaceSha256": recon["surfaceSha256"],
                    "cacheKeySha256": "2" * 64,
                    "vtpPath": str(recon_dir / recon["stagedVtpFileName"]),
                    "expectedVtpSha256": recon["stagedVtpSha256"],
                    "expectedVertexCount": recon["vertexCount"],
                    "expectedTriangleCount": recon["triangleCount"],
                    "expectedBoundsLPS": recon["boundsLPS"],
                    "surfaceAreaMm2": recon["surfaceAreaMm2"],
                    "meshEnclosedVolumeMm3": recon["meshEnclosedVolumeMm3"],
                    "sourceMaskVoxelCount": recon["sourceMaskVoxelCount"],
                    "sourceMaskVolumeMm3": recon["sourceMaskVolumeMm3"],
                    "sourceMaskVolumeMl": recon["sourceMaskVolumeMl"],
                    "volumeMeasurementNote": recon["volumeMeasurementNote"],
                    "algorithmId": recon["algorithmId"],
                    "algorithmVersion": recon["algorithmVersion"],
                    "vtkVersion": recon["vtkVersion"],
                    "isovalue": recon["isovalue"],
                    "boundaryPadVoxels": recon["boundaryPadVoxels"],
                    "parameters": recon["parameters"],
                },
                "sourceSegmentation": {
                    "ref": {"id": "seg-test", "revision": 2},
                    "contentSha256": "a" * 64,
                    "logicalDigestSha256": "c" * 64,
                    "sourceLogicalMaskSha256": seg_in["logicalMaskSha256"],
                    "segmentId": "seg-1-box",
                    "segmentNumber": 1,
                    "label": "Box",
                    "checkpointPayloadPath": seg_in["checkpointPayloadPath"],
                    "checkpointManifest": seg_in["checkpointManifest"],
                },
                "grid": grid,
                "approvalStatus": meta["approvalStatus"],
                "nonClinicalNotice": meta["nonClinicalNotice"],
                "provenance": meta["provenance"],
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_dir),
            }
        )
        _assert_no_local_paths(res)
        assert res["manifest"]["format"] == EXPORT_MESH_FORMAT_ID
        simp = res["manifest"]["simplification"]
        if case_name == "raw":
            assert simp["isSimplifiedOrSmoothed"] is False
            assert simp["errorMeasurementMethod"] == "exact-zero-unsimplified"
            assert simp["maxSimplificationErrorMm"] == 0.0
        else:
            assert simp["isSimplifiedOrSmoothed"] is True
            assert simp["errorMeasurementMethod"] == "vtk-cell-locator-vs-raw-flying-edges"
            assert simp["maxSimplificationErrorMm"] > 0.0
            assert simp["triangleReductionRatio"] > 0.1

        # Independent vtkXMLPolyDataReader readback
        reader = vtk.vtkXMLPolyDataReader()
        reader.SetFileName(str(out_dir / res["vtpFileName"]))
        reader.Update()
        poly = reader.GetOutput()
        assert poly.GetNumberOfPoints() == recon["vertexCount"]
        assert poly.GetNumberOfPolys() == recon["triangleCount"]
        fd = poly.GetFieldData()
        assert fd.GetAbstractArray("ms_coordinate_system").GetValue(0) == "LPS"
        assert fd.GetAbstractArray("ms_unit").GetValue(0) == "mm"
        assert fd.GetAbstractArray("ms_algorithm_id").GetValue(0) == "vtk.flying-edges-3d"
        assert fd.GetAbstractArray("ms_approval_status").GetValue(0) == "approved"


def test_export_preallocation_memory_budget_and_cancellation_and_protocol(
    tmp_path: pathlib.Path,
) -> None:
    grid = _make_grid((16, 14, 8))
    nx, ny, nz = grid["dimensionsXYZ"]
    ckpt_dir = tmp_path / "ckpts"
    ckpt_dir.mkdir()
    mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    mask[1:3, 2:5, 2:5] = 1
    seg_in = _encode_segment_input(
        mask_zyx=mask, grid=grid, segment_id="seg-1-liver", segment_number=1, label="Liver", ckpt_dir=ckpt_dir
    )
    meta = _base_metadata()

    # 1. Pre-allocation LIMIT_EXCEEDED via worker protocol
    out_budget = tmp_path / "out-budget"
    out_budget.mkdir()
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-budget",
            "type": "operation",
            "operation": "export.nifti",
            "payload": {
                "schemaVersion": 1,
                "exportId": "exp-budget-fail",
                "grid": grid,
                "compression": "gzip",
                "niftiVersion": "nifti-1",
                **meta,
                "segments": [seg_in],
                "overlapSummary": [],
                "outputDir": str(out_budget),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_budget),
                "limits": {
                    "maxMemoryBytes": 65536,
                    "reservedInteractiveBytes": 32768,
                },
            },
        }
    )
    assert should_exit is False
    assert resp["ok"] is False
    assert resp["error"]["code"] == "LIMIT_EXCEEDED"
    assert list(out_budget.iterdir()) == []

    # 2. Pre-created .ms-cancel sentinel cancels cleanly with zero staged export files
    out_cancel = tmp_path / "out-cancel"
    out_cancel.mkdir()
    (out_cancel / ".ms-cancel").write_text("cancel", encoding="utf-8")
    resp_cancel, _ = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-cancel",
            "type": "operation",
            "operation": "export.nifti",
            "payload": {
                "schemaVersion": 1,
                "exportId": "exp-cancel-test",
                "grid": grid,
                "compression": "gzip",
                "niftiVersion": "nifti-1",
                **meta,
                "segments": [seg_in],
                "overlapSummary": [],
                "outputDir": str(out_cancel),
                "allowedInputRoot": str(tmp_path),
                "allowedOutputRoot": str(out_cancel),
            },
        }
    )
    assert resp_cancel["ok"] is False
    assert resp_cancel["error"]["code"] == "CANCELLED"
    assert [p.name for p in out_cancel.iterdir()] == []


def _find_tcia_crlm_dir() -> pathlib.Path | None:
    """Locate read-only TCIA CRLM-CT-1005 cache via relative ancestor lookup (no hardcoded paths)."""
    import os

    env_dir = os.environ.get("MS_TCIA_CRLM_DIR", "").strip()
    if env_dir:
        candidate = pathlib.Path(env_dir)
        if (candidate / "ct").is_dir() and (candidate / "seg").is_dir():
            return candidate
    here = pathlib.Path(__file__).resolve()
    for ancestor in here.parents:
        candidate = ancestor / ".scratch" / "data" / "tcia-crlm"
        if (candidate / "ct").is_dir() and (candidate / "seg").is_dir():
            return candidate
    return None


def test_real_tcia_crlm_ct_1005_nifti_and_dicom_seg_roundtrip(
    tmp_path: pathlib.Path,
) -> None:
    """When real TCIA CRLM-CT-1005 cache is present, verify full 5-segment export & XOR == 0."""
    repo_scratch = _find_tcia_crlm_dir()
    if repo_scratch is None:
        pytest.skip("Read-only TCIA CRLM-CT-1005 cache not present on host.")
    ct_dir = repo_scratch / "ct"
    seg_dir = repo_scratch / "seg"

    seg_file = next(seg_dir.glob("*.dcm"))
    stage_ct = tmp_path / "stage-ct"
    stage_ct.mkdir()
    decoded_ct = decode_ct_series(
        ct_dir=ct_dir,
        output_dir=stage_ct,
        allowed_input_root=ct_dir,
        allowed_output_root=stage_ct,
    )
    target_ct = {
        "studyInstanceUid": decoded_ct["studyInstanceUid"],
        "seriesInstanceUid": decoded_ct["seriesInstanceUid"],
        "frameOfReferenceUid": decoded_ct["frameOfReferenceUid"],
        "regularGrid": decoded_ct["regularGrid"],
        "slices": [
            {
                "zIndex": sl["zIndex"],
                "sopInstanceUid": sl["sopInstanceUid"],
                "instanceNumber": sl["instanceNumber"],
                "imagePositionPatient": sl["imagePositionPatient"],
            }
            for sl in decoded_ct["slices"]
        ],
    }

    stage_seg = tmp_path / "stage-seg"
    stage_seg.mkdir()
    imported_seg = import_binary_seg_for_ct(
        seg_file=seg_file,
        target_ct=target_ct,
        output_dir=stage_seg,
        allowed_input_root=seg_dir,
        allowed_output_root=stage_seg,
    )
    assert imported_seg["segmentCount"] == 5

    worker_segments = []
    for seg in imported_seg["segments"]:
        ckpt_rel = seg["stagedCheckpointFileName"]
        worker_segments.append(
            {
                "segmentId": seg["segmentId"],
                "segmentNumber": seg["segmentNumber"],
                "label": seg["label"],
                **(
                    {"segmentedPropertyCategory": seg["segmentedPropertyCategory"]}
                    if seg.get("segmentedPropertyCategory")
                    else {}
                ),
                **(
                    {"segmentedPropertyType": seg["segmentedPropertyType"]}
                    if seg.get("segmentedPropertyType")
                    else {}
                ),
                "voxelCount": seg["voxelCount"],
                "volumeMm3": seg["volumeMm3"],
                "volumeMl": seg["volumeMl"],
                "bboxIjk": seg["bboxIjk"],
                "logicalMaskSha256": seg["logicalMaskSha256"],
                "objectDigestSha256": seg["objectDigestSha256"],
                "checkpointPayloadPath": str(stage_seg / ckpt_rel) if ckpt_rel else None,
                "checkpointManifest": seg["checkpointIndex"],
            }
        )

    meta = _base_metadata(seg_rev=1)
    out_nifti = tmp_path / "tcia-nifti"
    out_nifti.mkdir()
    nifti_res = export_nifti_segmentation(
        {
            "schemaVersion": 1,
            "exportId": "exp-tcia-nifti",
            "grid": decoded_ct["regularGrid"],
            "compression": "gzip",
            "niftiVersion": "nifti-1",
            **meta,
            "segments": worker_segments,
            "overlapSummary": imported_seg["overlapSummary"],
            "outputDir": str(out_nifti),
            "allowedInputRoot": str(stage_seg),
            "allowedOutputRoot": str(out_nifti),
        }
    )
    assert len(nifti_res["manifest"]["segments"]) == 5
    for seg_rec in nifti_res["manifest"]["segments"]:
        assert seg_rec["verifiedXorVoxels"] == 0

    out_seg = tmp_path / "tcia-seg"
    out_seg.mkdir()
    seg_res = export_dicom_seg(
        {
            "schemaVersion": 1,
            "exportId": "exp-tcia-seg",
            "targetCt": target_ct,
            "omitEmptyFrames": True,
            **meta,
            "segments": worker_segments,
            "overlapSummary": imported_seg["overlapSummary"],
            "outputDir": str(out_seg),
            "allowedInputRoot": str(stage_seg),
            "allowedOutputRoot": str(out_seg),
        }
    )
    reimport_dir = tmp_path / "tcia-seg-reimport"
    reimport_dir.mkdir()
    reimported = import_binary_seg_for_ct(
        seg_file=out_seg / seg_res["dicomFileName"],
        target_ct=target_ct,
        output_dir=reimport_dir,
        allowed_input_root=out_seg,
        allowed_output_root=reimport_dir,
    )
    assert reimported["segmentCount"] == 5
    orig_by_num = {s["segmentNumber"]: s for s in imported_seg["segments"]}
    reimp_by_num = {s["segmentNumber"]: s for s in reimported["segments"]}
    for num in range(1, 6):
        assert reimp_by_num[num]["voxelCount"] == orig_by_num[num]["voxelCount"]
        assert reimp_by_num[num]["logicalMaskSha256"] == orig_by_num[num]["logicalMaskSha256"]
