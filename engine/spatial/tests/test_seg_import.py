"""Tests for MS-13 multi-frame DICOM BINARY SEG import bound to pinned CT and D05 local mask decode."""

from __future__ import annotations

import base64
import hashlib
import json
import pathlib
import random
from typing import Any

import numpy as np
import pydicom
import pytest
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate
from pydicom.sequence import Sequence
from pydicom.uid import (
    CTImageStorage,
    ExplicitVRLittleEndian,
    SegmentationStorage,
    UID,
)

from medical_spatial_engine.dicom_decode import (
    DicomDecodeError,
    contains_local_filesystem_path,
    decode_ct_series,
)
from medical_spatial_engine.protocol import handle_message
from medical_spatial_engine.seg_import import (
    compute_canonical_slice_digest,
    import_binary_seg_for_ct,
    read_mask_checkpoint_roi,
)

STUDY_UID = "1.2.826.0.1.3680043.8.498.81301"
CT_SERIES_UID = "1.2.826.0.1.3680043.8.498.81302"
SEG_SERIES_UID = "1.2.826.0.1.3680043.8.498.81303"
SEG_SOP_UID = "1.2.826.0.1.3680043.8.498.81304"
FOR_UID = "1.2.826.0.1.3680043.8.498.81305"


def _make_coded_seq(code_val: str, scheme: str, meaning: str) -> Sequence:
    item = Dataset()
    item.CodeValue = code_val
    item.CodingSchemeDesignator = scheme
    item.CodeMeaning = meaning
    return Sequence([item])


def _make_target_ct(
    *,
    nx: int = 19,
    ny: int = 15,
    nz: int = 11,
    dx: float = 0.8,
    dy: float = 0.9,
    dz: float = 1.5,
    origin: tuple[float, float, float] = (-100.0, -110.0, -250.0),
    for_uid: str = FOR_UID,
    sop_prefix: str = "1.2.826.0.1.3680043.8.498.81310",
) -> dict[str, Any]:
    v2w = [
        dx, 0.0, 0.0, origin[0],
        0.0, dy, 0.0, origin[1],
        0.0, 0.0, dz, origin[2],
        0.0, 0.0, 0.0, 1.0,
    ]
    slices = [
        {
            "zIndex": z,
            "sopInstanceUid": f"{sop_prefix}.{z + 1}",
            "instanceNumber": 100 - z,
            "imagePositionPatient": [origin[0], origin[1], origin[2] + z * dz],
        }
        for z in range(nz)
    ]
    return {
        "studyInstanceUid": STUDY_UID,
        "seriesInstanceUid": CT_SERIES_UID,
        "frameOfReferenceUid": for_uid,
        "regularGrid": {
            "schemaVersion": 1,
            "spatial": {
                "kind": "patient",
                "frameId": f"dicom-for:{for_uid}",
                "dicomFrameOfReferenceUID": for_uid,
                "coordinateSystem": "LPS",
                "unit": "mm",
            },
            "dimensionsXYZ": [nx, ny, nz],
            "voxelToWorld": v2w,
            "voxelConvention": "zero-based-voxel-center",
            "storageOrder": "x-fastest",
            "dtype": "int16",
        },
        "slices": slices,
    }


def _write_synthetic_seg(
    out_path: pathlib.Path,
    *,
    target_ct: dict[str, Any],
    segments: list[dict[str, Any]],
    frames: list[dict[str, Any]],
    seg_type: str = "BINARY",
    ts_uid: str = str(ExplicitVRLittleEndian),
    for_uid: str | None = None,
    rows: int | None = None,
    cols: int | None = None,
    shared_iop: list[float] | None = None,
    shared_pixel_spacing: list[float] | None = None,
    encapsulated: bool = False,
) -> pathlib.Path:
    nx, ny, _nz = target_ct["regularGrid"]["dimensionsXYZ"]
    v2w = target_ct["regularGrid"]["voxelToWorld"]
    dx, dy = float(v2w[0]), float(v2w[5])
    eff_rows = ny if rows is None else rows
    eff_cols = nx if cols is None else cols

    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = UID(str(SegmentationStorage))
    fm.MediaStorageSOPInstanceUID = UID(SEG_SOP_UID)
    fm.TransferSyntaxUID = UID(ts_uid)
    fm.ImplementationClassUID = UID("1.2.826.0.1.3680043.8.498.99999")

    ds = FileDataset("", {}, file_meta=fm, preamble=b"\0" * 128)
    ds.Modality = "SEG"
    ds.SOPClassUID = UID(str(SegmentationStorage))
    ds.SOPInstanceUID = UID(SEG_SOP_UID)
    ds.StudyInstanceUID = UID(target_ct["studyInstanceUid"])
    ds.SeriesInstanceUID = UID(SEG_SERIES_UID)
    ds.FrameOfReferenceUID = UID(target_ct["frameOfReferenceUid"] if for_uid is None else for_uid)
    ds.SegmentationType = seg_type
    ds.Rows = eff_rows
    ds.Columns = eff_cols
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 1 if seg_type == "BINARY" else 8
    ds.BitsStored = 1 if seg_type == "BINARY" else 8
    ds.HighBit = 0 if seg_type == "BINARY" else 7
    ds.PixelRepresentation = 0
    ds.NumberOfFrames = len(frames)

    seg_seq_items = []
    for seg in segments:
        item = Dataset()
        item.SegmentNumber = int(seg["number"])
        item.SegmentLabel = str(seg["label"])
        if "description" in seg:
            item.SegmentDescription = str(seg["description"])
        item.SegmentAlgorithmType = str(seg.get("algorithmType", "MANUAL"))
        if "category" in seg:
            item.SegmentedPropertyCategoryCodeSequence = _make_coded_seq(*seg["category"])
        if "propertyType" in seg:
            item.SegmentedPropertyTypeCodeSequence = _make_coded_seq(*seg["propertyType"])
        seg_seq_items.append(item)
    ds.SegmentSequence = Sequence(seg_seq_items)

    shared_item = Dataset()
    po_item = Dataset()
    po_item.ImageOrientationPatient = shared_iop if shared_iop is not None else [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    shared_item.PlaneOrientationSequence = Sequence([po_item])
    pm_item = Dataset()
    pm_item.PixelSpacing = shared_pixel_spacing if shared_pixel_spacing is not None else [dy, dx]
    shared_item.PixelMeasuresSequence = Sequence([pm_item])
    ds.SharedFunctionalGroupsSequence = Sequence([shared_item])

    per_frame_items = []
    frame_planes: list[np.ndarray] = []
    for f in frames:
        fg = Dataset()
        seg_id = Dataset()
        seg_id.ReferencedSegmentNumber = int(f["segmentNumber"])
        fg.SegmentIdentificationSequence = Sequence([seg_id])

        pp = Dataset()
        pp.ImagePositionPatient = [float(v) for v in f["ipp"]]
        fg.PlanePositionSequence = Sequence([pp])

        ref_sops = f.get("refSops", [f["refSop"]])
        src_items = []
        for sop in ref_sops:
            si = Dataset()
            si.ReferencedSOPClassUID = UID(str(CTImageStorage))
            si.ReferencedSOPInstanceUID = UID(sop)
            src_items.append(si)
        deriv = Dataset()
        deriv.SourceImageSequence = Sequence(src_items)
        fg.DerivationImageSequence = Sequence([deriv])
        per_frame_items.append(fg)
        frame_planes.append(np.asarray(f["plane"], dtype=np.uint8))

    ds.PerFrameFunctionalGroupsSequence = Sequence(per_frame_items)

    if encapsulated:
        ds.PixelData = encapsulate([b"\x00\x01\x02\x03"])
    elif len(frame_planes) == 0:
        ds.PixelData = b""
    elif seg_type == "BINARY":
        stack = np.stack(frame_planes, axis=0)
        flat_bits = (stack.reshape(-1) > 0).astype(np.uint8)
        packed = np.packbits(flat_bits, bitorder="little").tobytes()
        if len(packed) % 2 == 1:
            packed += b"\x00"
        ds.PixelData = packed
    else:
        stack = np.stack(frame_planes, axis=0).astype(np.uint8)
        raw = stack.tobytes(order="C")
        if len(raw) % 2 == 1:
            raw += b"\x00"
        ds.PixelData = raw

    out_path.parent.mkdir(parents=True, exist_ok=True)
    pydicom.dcmwrite(out_path, ds, enforce_file_format=True)
    return out_path


def _unpack_packed_lsb(
    data_b64: str,
    dx: int,
    dy: int,
    dz: int,
    row_stride: int,
) -> np.ndarray:
    raw = base64.b64decode(data_b64)
    packed = np.frombuffer(raw, dtype=np.uint8).reshape((dz, dy, row_stride))
    return np.unpackbits(packed, axis=2, count=dx, bitorder="little")


def test_seg_import_shuffled_sparse_overlap_empty_tail_and_local_decode(tmp_path: pathlib.Path) -> None:
    """Verify non-mult-8 width (lx=13), tail chunk (nz=11 -> 8+3), empty object, shuffled sparse frames, overlaps, and selective D05 decode."""
    target_ct = _make_target_ct(nx=19, ny=15, nz=11)
    nx, ny, nz = 19, 15, 11

    # Segment 1: width 13 (x in [3, 16) -> 13 % 8 = 5, rowStrideBytes = 2), depth 11 (z in [0, 11) -> 2 chunks: [0,8) + tail [8,11))
    # Sparse: omit slices z=2, 5, 6 (zero-filled)
    mask1 = np.zeros((nz, ny, nx), dtype=np.uint8)
    for z in [0, 1, 3, 4, 7, 8, 9, 10]:
        mask1[z, 2:12, 3:16] = 1
        # Add asymmetric border pixel at x=15 (bit 12 -> byte 1 bit 4; bits 5..7 MUST stay 0!)
        mask1[z, 1, 15] = 1

    # Segment 2: overlaps Segment 1 in [5, 12) x [4, 10) x [3, 9), plus exclusive region [16, 18)
    mask2 = np.zeros((nz, ny, nx), dtype=np.uint8)
    for z in [3, 4, 7, 8]:
        mask2[z, 4:10, 5:12] = 1
        mask2[z, 4:6, 16:18] = 1

    # Segment 3: completely EMPTY object (zero referenced frames) -> metadata-only D05 checkpoint
    mask3 = np.zeros((nz, ny, nx), dtype=np.uint8)

    segments_meta = [
        {
            "number": 1,
            "label": "Liver",
            "description": "Full liver parenchyma",
            "algorithmType": "MANUAL",
            "category": ("123037004", "SCT", "Anatomical Structure"),
            "propertyType": ("10200004", "SCT", "Liver"),
        },
        {
            "number": 2,
            "label": "Tumor_1",
            "description": "Primary metastasis",
            "algorithmType": "SEMIAUTOMATIC",
            "category": ("49755003", "SCT", "Morphologically Abnormal Structure"),
            "propertyType": ("108369006", "SCT", "Neoplasm"),
        },
        {
            "number": 3,
            "label": "Empty_Vessel",
            "algorithmType": "MANUAL",
        },
    ]

    ordered_frames: list[dict[str, Any]] = []
    for z in range(nz):
        sl = target_ct["slices"][z]
        if np.any(mask1[z]):
            ordered_frames.append({"segmentNumber": 1, "refSop": sl["sopInstanceUid"], "ipp": sl["imagePositionPatient"], "plane": mask1[z]})
        if np.any(mask2[z]):
            ordered_frames.append({"segmentNumber": 2, "refSop": sl["sopInstanceUid"], "ipp": sl["imagePositionPatient"], "plane": mask2[z]})

    shuffled_frames = list(ordered_frames)
    random.Random(20261215).shuffle(shuffled_frames)

    seg_ordered_path = _write_synthetic_seg(
        tmp_path / "in" / "ordered.dcm",
        target_ct=target_ct,
        segments=segments_meta,
        frames=ordered_frames,
    )
    seg_shuffled_path = _write_synthetic_seg(
        tmp_path / "in" / "shuffled.dcm",
        target_ct=target_ct,
        segments=segments_meta,
        frames=shuffled_frames,
    )

    out_ord = tmp_path / "out_ord"
    out_shuf = tmp_path / "out_shuf"
    res_ord = import_binary_seg_for_ct(
        seg_ordered_path, out_ord, target_ct=target_ct, allowed_root=tmp_path
    )
    res_shuf = import_binary_seg_for_ct(
        seg_shuffled_path, out_shuf, target_ct=target_ct, allowed_root=tmp_path
    )

    # Shuffled vs ordered MUST yield identical logical digests, object digests, overlaps, and checkpoint payloads!
    assert res_shuf["contentDigestSha256"] == res_ord["contentDigestSha256"]
    assert res_shuf["segmentationLogicalDigestSha256"] == res_ord["segmentationLogicalDigestSha256"]
    assert res_shuf["overlapSummary"] == res_ord["overlapSummary"]
    assert not contains_local_filesystem_path(json.dumps(res_shuf))

    seg1, seg2, seg3 = res_shuf["segments"]
    # Check preserved labels, coded entries, non-mult-8 width & tail chunk
    assert seg1["segmentId"] == "seg-1-liver"
    assert seg1["label"] == "Liver"
    assert seg1["description"] == "Full liver parenchyma"
    assert seg1["segmentedPropertyCategory"]["codeValue"] == "123037004"
    assert seg1["segmentedPropertyType"]["codeMeaning"] == "Liver"
    assert seg1["voxelCount"] == int(np.count_nonzero(mask1))
    assert seg1["bboxIjk"] == [3, 16, 1, 12, 0, 11]
    assert seg1["checkpointIndex"]["localDimsXYZ"] == [13, 11, 11]
    assert seg1["checkpointIndex"]["rowStrideBytes"] == 2
    assert len(seg1["checkpointIndex"]["chunks"]) == 2
    assert seg1["checkpointIndex"]["chunks"][0]["globalZStart"] == 0
    assert seg1["checkpointIndex"]["chunks"][0]["globalZEnd"] == 8
    assert seg1["checkpointIndex"]["chunks"][1]["globalZStart"] == 8
    assert seg1["checkpointIndex"]["chunks"][1]["globalZEnd"] == 11  # tail chunk depth=3
    assert seg1["zeroFilledSliceCount"] == 3  # omitted slices 2, 5, 6

    # Check overlapping object independence
    assert seg2["voxelCount"] == int(np.count_nonzero(mask2))
    expected_ov = int(np.count_nonzero(np.logical_and(mask1 > 0, mask2 > 0)))
    ov_12 = next(o for o in res_shuf["overlapSummary"] if o["segmentNumbers"] == [1, 2])
    assert ov_12["overlapVoxelCount"] == expected_ov
    assert ov_12["relation"] == "partial_overlap"

    # Check empty object stores metadata only
    assert seg3["voxelCount"] == 0
    assert seg3["bboxIjk"] is None
    assert seg3["checkpointIndex"]["empty"] is True
    assert seg3["checkpointIndex"]["chunks"] == []
    assert seg3["stagedCheckpointFileName"] is None
    assert seg3["checkpointFileByteLength"] == 0

    # Selective local decode: read tail slice z=9 of seg1 with offset sub-ROI [4, 17, 0, 13, 9, 10]
    ckpt1_path = out_shuf / seg1["stagedCheckpointFileName"]
    roi_tail = read_mask_checkpoint_roi(
        checkpoint_manifest=seg1["checkpointIndex"],
        checkpoint_payload_path=ckpt1_path,
        roi_ijk=[4, 17, 0, 13, 9, 10],
        encoding="packed-lsb",
        allowed_input_root=out_shuf,
    )
    # MUST decode ONLY tail chunk index [1], NEVER chunk 0!
    assert roi_tail["decodedChunkIndices"] == [1]
    assert roi_tail["rowStrideBytes"] == 2  # ceil(13 / 8)
    # Verify trailing padding bits in packed-lsb are strictly zero
    raw_tail = base64.b64decode(roi_tail["dataBase64"])
    for row_idx in range(13):
        last_byte = raw_tail[row_idx * 2 + 1]
        assert (last_byte & 0b11100000) == 0
    unpacked_tail = _unpack_packed_lsb(roi_tail["dataBase64"], 13, 13, 1, 2)
    assert np.array_equal(unpacked_tail[0], mask1[9, 0:13, 4:17])
    assert roi_tail["sliceDigestsSha256"][0]["fullSliceCanonicalDigestSha256"] == seg1["sliceDigestsSha256"][9]

    # Verify physical LPS mapping of offset ROI origin [4, 0, 9]
    assert roi_tail["physicalMapping"]["originLPS"] == [
        round(-100.0 + 4 * 0.8, 6),
        -110.0,
        round(-250.0 + 9 * 1.5, 6),
    ]

    # Selective decode outside seg2 bbox (z=0) -> ZERO chunks decoded!
    ckpt2_path = out_shuf / seg2["stagedCheckpointFileName"]
    roi_miss = read_mask_checkpoint_roi(
        checkpoint_manifest=seg2["checkpointIndex"],
        checkpoint_payload_path=ckpt2_path,
        roi_ijk=[0, nx, 0, ny, 0, 1],
        encoding="u8-base64",
        allowed_input_root=out_shuf,
    )
    assert roi_miss["decodedChunkIndices"] == []
    assert roi_miss["nonEmptyVoxelCount"] == 0
    assert roi_miss["sliceDigestsSha256"][0]["fullSliceCanonicalDigestSha256"] == seg2["sliceDigestsSha256"][0]

    # Regression (MS-15 Blocker 1): Non-intersecting XY sub-ROI on a non-empty Z slice with
    # expected_full_slice_digests=None (the NIfTI segmentation.readMask path) MUST decode the
    # intersecting Z chunk to return the true fullSliceCanonicalDigestSha256 (NOT empty-slice digest)
    # while keeping ROI pixels all zero.
    roi_non_intersect_xy = read_mask_checkpoint_roi(
        checkpoint_manifest=seg1["checkpointIndex"],
        checkpoint_payload_path=ckpt1_path,
        roi_ijk=[0, 3, 0, 1, 9, 10],  # seg1 bbox is [3, 16, 1, 12, 0, 11] -> disjoint in XY, intersects in Z
        encoding="u8-base64",
        allowed_input_root=out_shuf,
        expected_full_slice_digests=None,
    )
    assert roi_non_intersect_xy["decodedChunkIndices"] == [1]
    assert roi_non_intersect_xy["nonEmptyVoxelCount"] == 0
    assert (
        roi_non_intersect_xy["sliceDigestsSha256"][0]["fullSliceCanonicalDigestSha256"]
        == seg1["sliceDigestsSha256"][9]
    )

    # Empty object read -> ZERO chunks decoded, all zeros, exact empty slice digest
    roi_empty = read_mask_checkpoint_roi(
        checkpoint_manifest=seg3["checkpointIndex"],
        checkpoint_payload_path=None,
        roi_ijk=[2, 11, 3, 10, 4, 7],
        encoding="packed-lsb",
    )
    assert roi_empty["empty"] is True
    assert roi_empty["decodedChunkIndices"] == []
    assert roi_empty["nonEmptyVoxelCount"] == 0
    assert roi_empty["sliceDigestsSha256"][0]["fullSliceCanonicalDigestSha256"] == seg3["sliceDigestsSha256"][4]

    # Bit-flip corruption on D05 checkpoint payload MUST fail with CORRUPT_ASSET!
    corrupt_bytes = bytearray(ckpt1_path.read_bytes())
    corrupt_bytes[-1] ^= 0xFF
    corrupt_path = out_shuf / "corrupt_seg1.d05.bin"
    corrupt_path.write_bytes(bytes(corrupt_bytes))
    with pytest.raises(DicomDecodeError) as exc_corrupt:
        read_mask_checkpoint_roi(
            checkpoint_manifest=seg1["checkpointIndex"],
            checkpoint_payload_path=corrupt_path,
            roi_ijk=[0, nx, 0, ny, 9, 10],
            encoding="packed-lsb",
            allowed_input_root=out_shuf,
        )
    assert exc_corrupt.value.code == "CORRUPT_ASSET"


def test_seg_import_negative_rejection_matrix(tmp_path: pathlib.Path) -> None:
    """Verify wrong CT source, duplicate conflicting frame, mismatched grid, FRACTIONAL, LABELMAP, compressed TS, and ambiguous SOP."""
    target_ct = _make_target_ct(nx=16, ny=12, nz=4)
    sl0 = target_ct["slices"][0]
    sl1 = target_ct["slices"][1]
    plane_a = np.zeros((12, 16), dtype=np.uint8)
    plane_a[2:6, 3:8] = 1
    plane_b = np.zeros((12, 16), dtype=np.uint8)
    plane_b[4:9, 5:10] = 1
    segs = [{"number": 1, "label": "Organ"}]
    good_frame = {"segmentNumber": 1, "refSop": sl0["sopInstanceUid"], "ipp": sl0["imagePositionPatient"], "plane": plane_a}

    cases: list[tuple[str, dict[str, Any], str, str]] = [
        (
            "wrong_source_sop",
            {"frames": [{**good_frame, "refSop": "1.2.826.0.1.3680043.8.498.99999.999"}]},
            "SPATIAL_MISMATCH",
            "DANGLING_SOURCE_SOP_REFERENCE",
        ),
        (
            "ambiguous_multi_sop",
            {"frames": [{**good_frame, "refSops": [sl0["sopInstanceUid"], sl1["sopInstanceUid"]]}]},
            "SPATIAL_MISMATCH",
            "AMBIGUOUS_SOURCE_SOP_REFERENCE",
        ),
        (
            "duplicate_conflicting_frame",
            {
                "frames": [
                    good_frame,
                    {"segmentNumber": 1, "refSop": sl0["sopInstanceUid"], "ipp": sl0["imagePositionPatient"], "plane": plane_b},
                ]
            },
            "SPATIAL_MISMATCH",
            "DUPLICATE_SEG_FRAME",
        ),
        (
            "mismatched_grid_dims",
            {"frames": [good_frame], "rows": 12, "cols": 14},
            "SPATIAL_MISMATCH",
            "GRID_DIMENSIONS_MISMATCH",
        ),
        (
            "mismatched_for_uid",
            {"frames": [good_frame], "for_uid": f"{FOR_UID}.999"},
            "SPATIAL_MISMATCH",
            "FRAME_OF_REFERENCE_MISMATCH",
        ),
        (
            "mismatched_iop",
            {"frames": [good_frame], "shared_iop": [0.0, 1.0, 0.0, -1.0, 0.0, 0.0]},
            "SPATIAL_MISMATCH",
            "SEG_IOP_MISMATCH",
        ),
        (
            "mismatched_pixel_spacing",
            {"frames": [good_frame], "shared_pixel_spacing": [1.25, 1.25]},
            "SPATIAL_MISMATCH",
            "SEG_PIXEL_SPACING_MISMATCH",
        ),
        (
            "mismatched_ipp",
            {
                "frames": [
                    {**good_frame, "ipp": [sl0["imagePositionPatient"][0], sl0["imagePositionPatient"][1], sl0["imagePositionPatient"][2] + 0.5]}
                ]
            },
            "SPATIAL_MISMATCH",
            "SEG_FRAME_POSITION_MISMATCH",
        ),
        (
            "fractional_seg_missing_threshold",
            {"frames": [good_frame], "seg_type": "FRACTIONAL"},
            "INVALID_ARGUMENT",
            "MISSING_FRACTIONAL_THRESHOLD",
        ),
        (
            "unsupported_surface_seg",
            {"frames": [good_frame], "seg_type": "SURFACE"},
            "UNSUPPORTED_FORMAT",
            "UNSUPPORTED_SEGMENTATION_TYPE",
        ),
        (
            "compressed_ts",
            {"frames": [good_frame], "ts_uid": "1.2.840.10008.1.2.4.90", "encapsulated": True},
            "UNSUPPORTED_FORMAT",
            "UNSUPPORTED_TRANSFER_SYNTAX",
        ),
        (
            "undefined_segment_number",
            {"frames": [{**good_frame, "segmentNumber": 9}]},
            "INVALID_ARGUMENT",
            "UNDEFINED_SEGMENT_NUMBER",
        ),
    ]

    for case_name, kwargs, expected_code, expected_reason in cases:
        seg_path = _write_synthetic_seg(
            tmp_path / "neg" / f"{case_name}.dcm",
            target_ct=target_ct,
            segments=segs,
            **kwargs,
        )
        out_dir = tmp_path / "neg_out" / case_name
        with pytest.raises(DicomDecodeError) as exc_info:
            import_binary_seg_for_ct(
                seg_path, out_dir, target_ct=target_ct, allowed_root=tmp_path
            )
        assert exc_info.value.code == expected_code, f"{case_name}: got {exc_info.value.code}"
        assert exc_info.value.details is not None
        assert exc_info.value.details.get("reason") == expected_reason
        assert not contains_local_filesystem_path(exc_info.value.message)
        # Ensure zero checkpoint artifacts were staged on failure
        assert not out_dir.exists() or list(out_dir.iterdir()) == []

    # Pre-allocation frame cap check before seg_ds.pixel_array decoding
    valid_seg_path = _write_synthetic_seg(
        tmp_path / "neg" / "frame_cap_valid.dcm",
        target_ct=target_ct,
        segments=segs,
        frames=[good_frame],
    )
    cap_out_dir = tmp_path / "neg_out" / "frame_cap"
    with pytest.raises(DicomDecodeError) as exc_cap:
        import_binary_seg_for_ct(
            valid_seg_path,
            cap_out_dir,
            target_ct=target_ct,
            allowed_root=tmp_path,
            max_allocation_bytes=100,  # smaller than 1 * 12 * 16 = 192 bytes
        )
    assert exc_cap.value.code == "LIMIT_EXCEEDED"
    assert exc_cap.value.details is not None
    assert exc_cap.value.details.get("reason") == "SEG_FRAME_ALLOCATION_LIMIT_EXCEEDED"
    assert not cap_out_dir.exists() or list(cap_out_dir.iterdir()) == []


def test_worker_protocol_seg_import_and_read_mask(tmp_path: pathlib.Path) -> None:
    """Verify stdio JSONL protocol wiring, progress events, stderr isolation, and path boundary."""
    target_ct = _make_target_ct(nx=12, ny=10, nz=6)
    sl2 = target_ct["slices"][2]
    plane = np.zeros((10, 12), dtype=np.uint8)
    plane[1:5, 2:11] = 1
    seg_path = _write_synthetic_seg(
        tmp_path / "proto" / "seg.dcm",
        target_ct=target_ct,
        segments=[{"number": 1, "label": "Lesion"}],
        frames=[{"segmentNumber": 1, "refSop": sl2["sopInstanceUid"], "ipp": sl2["imagePositionPatient"], "plane": plane}],
    )
    out_dir = tmp_path / "proto_out"

    progress_msgs: list[dict[str, Any]] = []
    stderr_lines: list[str] = []
    resp, should_exit = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-seg-1",
            "type": "operation",
            "operation": "segmentation.import",
            "payload": {
                "schemaVersion": 1,
                "segFile": str(seg_path),
                "outputDir": str(out_dir),
                "allowedInputRoot": str(tmp_path / "proto"),
                "allowedOutputRoot": str(out_dir),
                "targetCt": target_ct,
            },
        },
        emit_progress=progress_msgs.append,
        emit_stderr=stderr_lines.append,
    )
    assert should_exit is False
    assert resp["ok"] is True
    assert resp["operation"] == "segmentation.import"
    assert len(progress_msgs) >= 3
    assert any("[spatial-worker] segmentation.import" in line for line in stderr_lines)

    seg_entry = resp["result"]["segments"][0]
    ckpt_path = out_dir / seg_entry["stagedCheckpointFileName"]

    read_resp, should_exit_2 = handle_message(
        {
            "schemaVersion": 1,
            "id": "req-read-1",
            "type": "operation",
            "operation": "segmentation.readMask",
            "payload": {
                "schemaVersion": 1,
                "checkpointManifest": seg_entry["checkpointIndex"],
                "checkpointPayloadPath": str(ckpt_path),
                "allowedInputRoot": str(out_dir),
                "roiIjk": [0, 12, 0, 10, 2, 3],
                "encoding": "u8-base64",
            },
        },
        emit_stderr=stderr_lines.append,
    )
    assert should_exit_2 is False
    assert read_resp["ok"] is True
    raw_u8 = np.frombuffer(base64.b64decode(read_resp["result"]["dataBase64"]), dtype=np.uint8).reshape((1, 10, 12))
    assert np.array_equal(raw_u8[0], plane)
    assert read_resp["result"]["sliceDigestsSha256"][0]["fullSliceCanonicalDigestSha256"] == compute_canonical_slice_digest(plane)


def _find_local_tcia_crlm_dirs() -> tuple[pathlib.Path, pathlib.Path, pathlib.Path] | None:
    repo_root = pathlib.Path(__file__).resolve().parents[3]
    candidates = [
        repo_root / ".scratch" / "data",
        repo_root.parent.parent / ".scratch" / "data",
    ]
    for data_root in candidates:
        ct_dir = data_root / "tcia-crlm" / "ct"
        seg_dir = data_root / "tcia-crlm" / "seg"
        m0_manifest = data_root / "m0-decoded" / "seg-manifest.json"
        if ct_dir.is_dir() and seg_dir.is_dir() and m0_manifest.is_file():
            seg_files = sorted(seg_dir.glob("*.dcm"))
            if seg_files:
                return ct_dir, seg_files[0], m0_manifest
    return None


def test_real_crlm_ct_1005_full_5_segment_slicer_parity(tmp_path: pathlib.Path) -> None:
    """Cross-check real TCIA CRLM-CT-1005 SEG import & D05 readMask against M0 Slicer 5.12.4 parity reference."""
    found = _find_local_tcia_crlm_dirs()
    if found is None:
        pytest.skip("Local TCIA CRLM-CT-1005 dataset not present in offline CI environment.")

    ct_dir, seg_file, m0_manifest_path = found
    m0_ref = json.loads(m0_manifest_path.read_text(encoding="utf-8"))

    ct_out = tmp_path / "ct_stage"
    ct_decoded = decode_ct_series(ct_dir, ct_out, allowed_input_root=ct_dir, allowed_output_root=ct_out)
    target_ct = {
        "studyInstanceUid": ct_decoded["studyInstanceUid"],
        "seriesInstanceUid": ct_decoded["seriesInstanceUid"],
        "frameOfReferenceUid": ct_decoded["frameOfReferenceUid"],
        "regularGrid": ct_decoded["regularGrid"],
        "slices": [
            {
                "zIndex": s["zIndex"],
                "sopInstanceUid": s["sopInstanceUid"],
                "instanceNumber": s["instanceNumber"],
                "imagePositionPatient": s["imagePositionPatient"],
            }
            for s in ct_decoded["slices"]
        ],
    }

    seg_out = tmp_path / "seg_stage"
    imported = import_binary_seg_for_ct(
        seg_file,
        seg_out,
        target_ct=target_ct,
        allowed_input_root=seg_file.parent,
        allowed_output_root=seg_out,
    )

    assert imported["segmentCount"] == 5
    assert imported["segmentationLogicalDigestSha256"] == m0_ref["segmentationLogicalDigestSha256"]

    # Verify all 5 segments match M0 Slicer 5.12.4 exact voxel counts & canonical D05 logicalMaskSha256
    ref_by_num = {int(s["segmentNumber"]): s for s in m0_ref["segments"]}
    for seg in imported["segments"]:
        ref_seg = ref_by_num[int(seg["segmentNumber"])]
        assert seg["label"] == ref_seg["segmentLabel"]
        assert seg["voxelCount"] == ref_seg["voxelCount"]
        assert seg["logicalMaskSha256"] == ref_seg["logicalMaskSha256"]
        assert seg["checkpointIndex"]["codec"] == "zstd"
        assert seg["checkpointIndex"]["chunkDepthZ"] == 8

    # Verify all 10 pairwise overlap counts match M0 Slicer 5.12.4 reference exactly
    ref_ov = {tuple(o["segmentNumbers"]): o["overlapVoxelCount"] for o in m0_ref["overlaps"]}
    got_ov = {tuple(o["segmentNumbers"]): o["overlapVoxelCount"] for o in imported["overlapSummary"]}
    assert got_ov == ref_ov

    # Verify overlapping landmark tumor_1_interior [124, 167, 87] across Liver (#1), Liver Remnant (#2), Tumor_1 (#5)
    by_num = {int(s["segmentNumber"]): s for s in imported["segments"]}
    for sn, expected_val in [(1, 1), (2, 0), (5, 1)]:
        seg = by_num[sn]
        res_mask = read_mask_checkpoint_roi(
            checkpoint_manifest=seg["checkpointIndex"],
            checkpoint_payload_path=seg_out / seg["stagedCheckpointFileName"],
            roi_ijk=[120, 130, 165, 170, 87, 88],
            encoding="u8-base64",
            allowed_input_root=seg_out,
        )
        assert len(res_mask["decodedChunkIndices"]) == 1
        arr = np.frombuffer(base64.b64decode(res_mask["dataBase64"]), dtype=np.uint8).reshape((1, 5, 10))
        assert int(arr[0, 167 - 165, 124 - 120]) == expected_val
        assert res_mask["sliceDigestsSha256"][0]["fullSliceCanonicalDigestSha256"] == seg["sliceDigestsSha256"][87]
