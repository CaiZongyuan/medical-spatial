from __future__ import annotations

import base64
import hashlib
import math
import subprocess
import sys
from typing import Any

import httpx
import pytest

from medical_spatial import (
    ArtifactRef,
    LocalMaskRoi,
    LocalVolumeRoi,
    MedicalSpatialClient,
    MedicalSpatialError,
    OptionalDependencyError,
    ValidationError,
    assert_grids_match,
    compute_packed_mask_sha256,
    compute_roi_grid,
    decode_algorithm_roi_arrays,
    decode_read_mask_roi,
    has_numpy,
    pack_binary_mask_lsb,
    require_numpy,
    unpack_binary_mask_lsb,
    validate_binary_mask_array,
    voxel_xyz_to_world_lps,
)


def _make_oblique_anisotropic_grid() -> dict[str, Any]:
    """
    Construct an explicit anisotropic, asymmetric, 3D oblique rotated RegularGrid:
    - dimensionsXYZ: (19, 13, 11) — all distinct primes
    - spacing: (0.65, 1.15, 2.5) mm — strictly anisotropic
    - non-identity 3D rotation R = Rz(22.5 deg) @ Ry(-14.0 deg) @ Rx(18.0 deg)
    - non-zero LPS origin: (-42.5, 18.75, -105.25) mm
    """
    ax = math.radians(18.0)
    ay = math.radians(-14.0)
    az = math.radians(22.5)

    cx, sx = math.cos(ax), math.sin(ax)
    cy, sy = math.cos(ay), math.sin(ay)
    cz, sz = math.cos(az), math.sin(az)

    rx = [[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]]
    ry = [[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]]
    rz = [[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]]

    def mm(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
        return [
            [sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)]
            for i in range(3)
        ]

    rot = mm(mm(rz, ry), rx)
    sp = (0.65, 1.15, 2.5)
    orig = (-42.5, 18.75, -105.25)

    mat = [
        rot[0][0] * sp[0], rot[0][1] * sp[1], rot[0][2] * sp[2], orig[0],
        rot[1][0] * sp[0], rot[1][1] * sp[1], rot[1][2] * sp[2], orig[1],
        rot[2][0] * sp[0], rot[2][1] * sp[1], rot[2][2] * sp[2], orig[2],
        0.0, 0.0, 0.0, 1.0,
    ]
    return {
        "schemaVersion": 1,
        "spatial": {
            "kind": "patient",
            "frameId": "frame-oblique-aniso-19x13x11",
            "coordinateSystem": "LPS",
            "unit": "mm",
        },
        "dimensionsXYZ": [19, 13, 11],
        "voxelToWorld": mat,
        "storageOrder": "x-fastest",
        "dtype": "int16",
    }


def test_lazy_import_keeps_numpy_unloaded_on_sdk_import_and_pure_spatial_ops() -> None:
    """Fresh subprocess proves importing SDK & pure spatial math never eagerly imports numpy/vtk/SimpleITK."""
    code = (
        "import sys, medical_spatial; "
        "g = {"
        "'schemaVersion': 1, "
        "'spatial': {'kind': 'patient', 'frameId': 'f1', 'coordinateSystem': 'LPS', 'unit': 'mm'}, "
        "'dimensionsXYZ': [19, 13, 11], "
        "'voxelToWorld': [0.65,0,0,-42.5, 0,1.15,0,18.75, 0,0,2.5,-105.25, 0,0,0,1], "
        "'storageOrder': 'x-fastest', 'dtype': 'int16'"
        "}; "
        "_ = medical_spatial.has_numpy(); "
        "roi_grid, crop_aff = medical_spatial.compute_roi_grid(g, [3, 12, 2, 9, 1, 6]); "
        "p = medical_spatial.voxel_xyz_to_world_lps(roi_grid['voxelToWorld'], 2, 3, 4); "
        "heavy = [m for m in ('numpy', 'vtk', 'vtkmodules', 'SimpleITK', 'scipy') if m in sys.modules]; "
        "assert heavy == [], f'Eagerly imported heavy modules: {heavy}'; "
        "print('OK', len(crop_aff), round(p[0], 4))"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, f"Subprocess failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    assert proc.stdout.strip().startswith("OK 16")


def test_optional_numpy_missing_raises_structured_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """When numpy is absent, explicit array helpers raise OptionalDependencyError with install guidance."""
    monkeypatch.setitem(sys.modules, "numpy", None)

    with pytest.raises(OptionalDependencyError) as exc_info:
        require_numpy("test feature")
    err = exc_info.value
    assert isinstance(err, ValidationError)
    assert isinstance(err, MedicalSpatialError)
    assert err.code == "OPTIONAL_DEPENDENCY_MISSING"
    assert err.retryable is False
    assert err.details is not None
    assert err.details["package"] == "numpy"
    assert err.details["extra"] == "numpy"
    assert any("medical-spatial[numpy]" in s for s in err.suggestions)

    # Client explicit array helpers must also raise OptionalDependencyError before HTTP calls
    called = {"count": 0}

    def fail_transport(_req: httpx.Request) -> httpx.Response:
        called["count"] += 1
        return httpx.Response(500)

    with MedicalSpatialClient(
        "http://127.0.0.1:45901",
        token="tok",
        workspace_id="ws-1",
        project_id="proj-1",
        transport=httpx.MockTransport(fail_transport),
    ) as client:
        with pytest.raises(OptionalDependencyError) as read_exc:
            client.segmentations.read_mask_array("seg-1@1", segment_id="seg-tumor", roi_ijk=[0, 2, 0, 2, 0, 2])
        assert read_exc.value.code == "OPTIONAL_DEPENDENCY_MISSING"

        with pytest.raises(OptionalDependencyError) as alg_exc:
            client.algorithm.read_roi_arrays("vol-1@1", roi_ijk=[0, 2, 0, 2, 0, 2])
        assert alg_exc.value.code == "OPTIONAL_DEPENDENCY_MISSING"

    assert called["count"] == 0, "Missing optional numpy must fail locally before sending HTTP requests"


def test_multi_object_explicit_segment_id_required() -> None:
    """Attempting to read or submit a mask without explicit segment_id fails with INVALID_ARGUMENT."""
    with MedicalSpatialClient(
        "http://127.0.0.1:45902",
        token="tok",
        workspace_id="ws-1",
        project_id="proj-1",
        transport=httpx.MockTransport(lambda _req: httpx.Response(500)),
    ) as client:
        with pytest.raises(ValidationError) as exc1:
            client.segmentations.read_mask("seg-multi@1", roi_ijk=[0, 2, 0, 2, 0, 2])
        assert exc1.value.code == "INVALID_ARGUMENT"
        assert exc1.value.details is not None
        assert exc1.value.details["reason"] == "EXPLICIT_SEGMENT_REQUIRED"

        with pytest.raises(ValidationError) as exc2:
            client.segmentations.read_mask_array("seg-multi@1", roi_ijk=[0, 2, 0, 2, 0, 2])
        assert exc2.value.code == "INVALID_ARGUMENT"
        assert exc2.value.details is not None
        assert exc2.value.details["reason"] == "EXPLICIT_SEGMENT_REQUIRED"

        with pytest.raises(ValidationError) as exc3:
            client.algorithm.read_roi_input(
                "vol-1@1",
                roi_ijk=[0, 2, 0, 2, 0, 2],
                source_segmentation="seg-multi@1",
                segment_id=None,
            )
        assert exc3.value.code == "INVALID_ARGUMENT"
        assert exc3.value.details is not None
        assert exc3.value.details["reason"] == "EXPLICIT_SEGMENT_REQUIRED"

        with pytest.raises(ValidationError) as exc4:
            client.algorithm.submit_mask_array(
                None,
                result_type="local-mask-draft",
                target_grid=_make_oblique_anisotropic_grid(),
                target_segment_id=None,
                declared_algorithm={"algorithmName": "x", "algorithmVersion": "1", "environment": "py"},
                declared_inputs={"sourceVolume": {"id": "v", "revision": 1}, "sourceVolumeDigestSha256": "0" * 64},
            )
        assert exc4.value.code == "INVALID_ARGUMENT"
        assert exc4.value.details is not None
        assert exc4.value.details["reason"] == "EXPLICIT_SEGMENT_REQUIRED"


def test_malformed_sse_json_raises_medical_spatial_error() -> None:
    """MS-58 polish: malformed SSE data payload wraps into MedicalSpatialError instead of JSONDecodeError."""
    bad_sse = "id: 1\nevent: workspace.updated\ndata: {not-valid-json\n\n"
    transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, text=bad_sse, headers={"Content-Type": "text/event-stream"})
    )
    with MedicalSpatialClient(
        "http://127.0.0.1:45903",
        token="tok",
        workspace_id="ws-1",
        transport=transport,
    ) as client:
        with pytest.raises(MedicalSpatialError) as exc_info:
            client.events.read_snapshot()
        assert exc_info.value.code == "INTERNAL_ERROR"
        assert exc_info.value.operation_id == "events.stream"


@pytest.mark.skipif(not has_numpy(), reason="Optional [numpy] extra not installed")
def test_anisotropic_asymmetric_oblique_grid_point_by_point_zyx_xyz_affine() -> None:
    """
    Point-by-point verification across ALL 315 voxels of an asymmetric ROI [3,12,2,9,1,6]
    on a rotated/oblique anisotropic asymmetric grid (19x13x11, 0.65x1.15x2.5 mm).
    """
    np = require_numpy("oblique affine unit test")
    source_grid = _make_oblique_anisotropic_grid()
    roi_ijk = [3, 12, 2, 9, 1, 6]  # dx=9, dy=7, dz=5 (all distinct!)
    x0, x1, y0, y1, z0, z1 = roi_ijk
    dx, dy, dz = x1 - x0, y1 - y0, z1 - z0
    roi_grid, crop_affine = compute_roi_grid(source_grid, roi_ijk)

    # Build deterministic global volume & binary mask where every voxel encodes its exact global (gx, gy, gz)
    nx, ny, nz = source_grid["dimensionsXYZ"]
    global_vol = np.zeros((nz, ny, nx), dtype=np.dtype("<i2"))
    global_mask = np.zeros((nz, ny, nx), dtype=np.uint8)
    for gz in range(nz):
        for gy in range(ny):
            for gx in range(nx):
                global_vol[gz, gy, gx] = gx + 100 * gy + 10000 * (gz % 3)
                if (gx + 2 * gy + 3 * gz) % 5 == 0:
                    global_mask[gz, gy, gx] = 1

    sub_vol = np.ascontiguousarray(global_vol[z0:z1, y0:y1, x0:x1], dtype=np.dtype("<i2"))
    sub_mask = np.ascontiguousarray(global_mask[z0:z1, y0:y1, x0:x1], dtype=np.uint8)
    sub_vol_bytes = sub_vol.tobytes(order="C")
    sub_mask_u8_bytes = sub_mask.tobytes(order="C")
    sub_mask_packed_bytes = pack_binary_mask_lsb(sub_mask)

    # 1. Decode via decode_algorithm_roi_arrays (both volume & mask, u8-base64)
    alg_payload = {
        "schemaVersion": 1,
        "sourceVolume": {"id": "vol-oblique", "revision": 1},
        "sourceVolumeDigestSha256": "a" * 64,
        "sourceGrid": source_grid,
        "intensityUnit": "HU",
        "sourceSegmentation": {"id": "seg-oblique", "revision": 1},
        "segmentId": "seg-tumor",
        "sourceSegmentationContentDigestSha256": "b" * 64,
        "sourceSegmentLogicalMaskSha256": "c" * 64,
        "roiIjk": roi_ijk,
        "roiOffsetIjk": [x0, y0, z0],
        "roiDimensionsXYZ": [dx, dy, dz],
        "roiGrid": roi_grid,
        "cropToSourceOffsetIjk": [x0, y0, z0],
        "cropToSourceAffine": crop_affine,
        "verifiedInputDigestSha256": "d" * 64,
        "volumeRoi": {
            "dtype": "int16",
            "storageOrder": "x-fastest",
            "arrayShapeZYX": [dz, dy, dx],
            "byteLength": len(sub_vol_bytes),
            "sha256": hashlib.sha256(sub_vol_bytes).hexdigest(),
            "dataBase64": base64.b64encode(sub_vol_bytes).decode("ascii"),
        },
        "maskRoi": {
            "segmentId": "seg-tumor",
            "segmentNumber": 2,
            "label": "Tumor",
            "encoding": "u8-base64",
            "bitOrder": "uint8-boolean",
            "rowStrideBytes": dx,
            "dimensionsXYZ": [dx, dy, dz],
            "nonEmptyVoxelCount": int(np.count_nonzero(sub_mask)),
            "byteLength": len(sub_mask_u8_bytes),
            "sha256": hashlib.sha256(sub_mask_u8_bytes).hexdigest(),
            "dataBase64": base64.b64encode(sub_mask_u8_bytes).decode("ascii"),
            "sliceDigestsSha256": ["0" * 64] * dz,
        },
    }
    bundle = decode_algorithm_roi_arrays(alg_payload)
    assert isinstance(bundle.volume, LocalVolumeRoi)
    assert isinstance(bundle.mask, LocalMaskRoi)
    assert bundle.volume.shape_zyx == (5, 7, 9)
    assert bundle.mask.shape_zyx == (5, 7, 9)
    assert bundle.volume.array.shape == (5, 7, 9)
    assert bundle.mask.array.shape == (5, 7, 9)
    assert bundle.mask.offset_xyz == (3, 2, 1)
    assert bundle.mask.roi_ijk == (3, 12, 2, 9, 1, 6)

    # Verify local origin matches global (x0, y0, z0)
    expected_origin = voxel_xyz_to_world_lps(source_grid["voxelToWorld"], x0, y0, z0)
    for axis in range(3):
        assert abs(bundle.mask.local_origin_lps[axis] - expected_origin[axis]) < 1e-12
        assert abs(bundle.volume.local_origin_lps[axis] - expected_origin[axis]) < 1e-12

    # Point-by-point verification across ALL 315 voxels (every corner + every interior voxel!)
    max_err_mm = 0.0
    for lz in range(dz):
        for ly in range(dy):
            for lx in range(dx):
                gx, gy, gz = bundle.mask.local_zyx_to_global_xyz(lz, ly, lx)
                assert (gx, gy, gz) == (x0 + lx, y0 + ly, z0 + lz)

                # Value parity (proves ZYX C-order indexing matches global x-fastest grid)
                assert int(bundle.volume.array[lz, ly, lx]) == int(global_vol[gz, gy, gx])
                assert int(bundle.mask.array[lz, ly, lx]) == int(global_mask[gz, gy, gx])

                # Physical LPS coordinate parity: local_zyx_to_world_lps == global_xyz_to_world_lps
                p_local = bundle.mask.local_zyx_to_world_lps(lz, ly, lx)
                p_global = bundle.mask.global_xyz_to_world_lps(gx, gy, gz)
                dist = math.sqrt(sum((a - b) ** 2 for a, b in zip(p_local, p_global, strict=True)))
                max_err_mm = max(max_err_mm, dist)
                assert dist < 1e-12

    assert max_err_mm < 1e-12

    # 2. Decode via decode_read_mask_roi with packed-lsb encoding and verify bit-exact equality
    read_mask_payload = {
        "segmentation": {"id": "seg-oblique", "revision": 1},
        "segmentId": "seg-tumor",
        "segmentNumber": 2,
        "segmentLabel": "Tumor",
        "roiIjk": roi_ijk,
        "originIjk": [x0, y0, z0],
        "dimensionsXYZ": [dx, dy, dz],
        "rowStrideBytes": (dx + 7) // 8,
        "encoding": "packed-lsb",
        "bitOrder": "little",
        "dataBase64": base64.b64encode(sub_mask_packed_bytes).decode("ascii"),
        "dataSha256": hashlib.sha256(sub_mask_packed_bytes).hexdigest(),
        "dataByteLength": len(sub_mask_packed_bytes),
        "nonEmptyVoxelCount": int(np.count_nonzero(sub_mask)),
        "physicalMapping": {
            "coordinateSystem": "LPS",
            "unit": "mm",
            "frameId": source_grid["spatial"]["frameId"],
            "originLPS": list(expected_origin),
            "voxelToWorld": roi_grid["voxelToWorld"],
        },
    }
    mask_roi_packed = decode_read_mask_roi(read_mask_payload, source_grid=source_grid)
    assert np.array_equal(mask_roi_packed.array, bundle.mask.array)
    assert mask_roi_packed.before_packed_sha256 == bundle.mask.before_packed_sha256
    assert mask_roi_packed.before_packed_sha256 == compute_packed_mask_sha256(sub_mask)
    assert np.array_equal(unpack_binary_mask_lsb(sub_mask_packed_bytes, (dx, dy, dz)), sub_mask)


@pytest.mark.skipif(not has_numpy(), reason="Optional [numpy] extra not installed")
def test_mask_array_validation_rejects_wrong_axis_dtype_values_and_grid_mismatch() -> None:
    """Reject transposed XYZ arrays, wrong dtypes, non-binary values, and mismatched grids."""
    np = require_numpy("mask validation tests")
    # Asymmetric dims (dx=9, dy=7, dz=5) -> expected ZYX shape (5, 7, 9)
    valid = np.zeros((5, 7, 9), dtype=np.uint8)
    valid[1:3, 2:4, 3:6] = 1
    checked = validate_binary_mask_array(valid, expected_dimensions_xyz=(9, 7, 5))
    assert checked.shape == (5, 7, 9)
    assert checked.dtype == np.uint8

    # 1. Wrong axis order: transposed (dx, dy, dz) = (9, 7, 5)
    transposed = np.transpose(valid, (2, 1, 0))
    assert transposed.shape == (9, 7, 5)
    with pytest.raises(ValidationError) as ax_exc:
        validate_binary_mask_array(transposed, expected_dimensions_xyz=(9, 7, 5))
    assert ax_exc.value.code == "INVALID_ARGUMENT"
    assert ax_exc.value.details is not None
    assert ax_exc.value.details["reason"] == "AXIS_ORDER_MISMATCH"
    assert ax_exc.value.details["suspectedXyzTransposition"] is True

    # 2. Wrong dtypes: float32, int16, bool
    for bad_dtype in (np.float32, np.int16, np.bool_):
        bad_arr = valid.astype(bad_dtype)
        with pytest.raises(ValidationError) as dt_exc:
            validate_binary_mask_array(bad_arr, expected_dimensions_xyz=(9, 7, 5))
        assert dt_exc.value.code == "INVALID_ARGUMENT"
        assert dt_exc.value.details is not None
        assert dt_exc.value.details["reason"] == "INVALID_MASK_DTYPE"

    # 3. Non-binary uint8 values (2 or 255)
    non_binary = valid.copy()
    non_binary[2, 3, 4] = 2
    with pytest.raises(ValidationError) as nb_exc:
        validate_binary_mask_array(non_binary, expected_dimensions_xyz=(9, 7, 5))
    assert nb_exc.value.code == "INVALID_ARGUMENT"
    assert nb_exc.value.details is not None
    assert nb_exc.value.details["reason"] == "NON_BINARY_MASK_VALUES"

    # 4. Grid spatial mismatch (perturbed affine & different frameId)
    grid_a = _make_oblique_anisotropic_grid()
    grid_b = _make_oblique_anisotropic_grid()
    grid_b["voxelToWorld"][3] += 0.25  # shift origin by 0.25 mm
    with pytest.raises(ValidationError) as g_exc:
        assert_grids_match(grid_a, grid_b)
    assert g_exc.value.code == "SPATIAL_MISMATCH"

    grid_c = _make_oblique_anisotropic_grid()
    grid_c["spatial"] = {**grid_c["spatial"], "frameId": "different-frame"}
    with pytest.raises(ValidationError) as f_exc:
        assert_grids_match(grid_a, grid_c)
    assert f_exc.value.code == "SPATIAL_MISMATCH"
