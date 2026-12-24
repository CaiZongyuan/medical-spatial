from __future__ import annotations

import gzip
import hashlib
import importlib.util
import json
import os
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest

from medical_spatial import (
    ExportVolumeNiftiJobHandle,
    MedicalSpatialClient,
    ValidationError,
    contains_local_filesystem_path,
)

MOCK_TIME = "2026-12-24T08:00:00.000Z"
TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parent.parent.parent
LIVE_SERVER_SCRIPT = TESTS_DIR / "helpers" / "live_server.mjs"
SERVER_DIST = REPO_ROOT / "apps" / "server" / "dist" / "service-manager.js"


def _make_nifti1_gz_bytes(
    dims_xyz: tuple[int, int, int],
    affine_lps: list[float],
    voxel_values: list[float],
) -> bytes:
    nx, ny, nz = dims_xyz
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 16)  # float32
    struct.pack_into("<h", hdr, 72, 32)  # bitpix
    ras = [
        -affine_lps[0], -affine_lps[1], -affine_lps[2], -affine_lps[3],
        -affine_lps[4], -affine_lps[5], -affine_lps[6], -affine_lps[7],
        affine_lps[8], affine_lps[9], affine_lps[10], affine_lps[11],
    ]
    struct.pack_into("<4f", hdr, 76, 1.0, 1.0, 1.0, 2.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
    hdr[123] = 2  # mm
    struct.pack_into("<2h", hdr, 252, 0, 1)  # sform only
    struct.pack_into("<12f", hdr, 280, *ras)
    hdr[344:348] = b"n+1\x00"
    payload = struct.pack(f"<{len(voxel_values)}f", *voxel_values)
    return gzip.compress(bytes(hdr) + payload)


def _exact_export_volume_nifti_result(
    *,
    export_id: str,
    asset_id: str,
    file_name: str,
    nifti_sha: str,
    byte_length: int,
    dims: tuple[int, int, int],
    affine_lps: list[float],
    frame_id: str,
    dtype: str = "float32",
    compression: str = "gzip",
    nifti_version: str = "nifti-1",
) -> dict[str, Any]:
    """Build an exact `ExportVolumeNiftiOutputSchema`-shaped Core payload (no bogus top-level keys!)."""
    return {
        "schemaVersion": 1,
        "workspaceId": "ws-py-d4",
        "projectId": "proj-py-d4",
        "exportId": export_id,
        "format": "nifti-volume-v1",
        "nonClinicalNotice": "Research use only.",
        "sourceVolume": {"id": "vol_t1", "revision": 1},
        "approvalStatus": {
            "status": "unapproved-reference",
            "approvedHead": None,
            "isExportingApprovedHead": False,
            "notice": "Unapproved volume.",
        },
        "spatial": {
            "coordinateSystem": "LPS",
            "niftiCoordinateSystem": "RAS+",
            "rasToLpsConversion": "diag(-1,-1,1,1)",
            "unit": "mm",
            "frameId": frame_id,
            "dimensionsXYZ": list(dims),
            "voxelToWorld": affine_lps,
            "voxelToWorldRas": [
                -affine_lps[0], -affine_lps[1], -affine_lps[2], -affine_lps[3],
                -affine_lps[4], -affine_lps[5], -affine_lps[6], -affine_lps[7],
                affine_lps[8], affine_lps[9], affine_lps[10], affine_lps[11],
                0.0, 0.0, 0.0, 1.0,
            ],
            "spacingMm": [1.0, 1.0, 2.0],
            "hasShear": False,
            "qformCode": 1,
            "sformCode": 1,
            "qformOmittedDueToShear": False,
        },
        "niftiAsset": {
            "assetId": asset_id,
            "sha256": nifti_sha,
            "byteLength": byte_length,
            "mediaType": "application/gzip",
        },
        "manifestAsset": {
            "assetId": "asset-manifest-1",
            "sha256": "c" * 64,
            "byteLength": 512,
            "mediaType": "application/json",
        },
        "files": [
            {
                "fileName": file_name,
                "role": "nifti-volume",
                "mediaType": "application/gzip",
                "asset": {
                    "assetId": asset_id,
                    "sha256": nifti_sha,
                    "byteLength": byte_length,
                },
            }
        ],
        "manifest": {
            "schemaVersion": 1,
            "format": "nifti-volume-v1",
            "exportId": export_id,
            "nonClinicalNotice": "Research use only.",
            "sourceVolume": {"id": "vol_t1", "revision": 1},
            "approvalStatus": {
                "status": "unapproved-reference",
                "approvedHead": None,
                "isExportingApprovedHead": False,
                "notice": "Unapproved volume.",
            },
            "spatial": {
                "coordinateSystem": "LPS",
                "niftiCoordinateSystem": "RAS+",
                "rasToLpsConversion": "diag(-1,-1,1,1)",
                "unit": "mm",
                "frameId": frame_id,
                "dimensionsXYZ": list(dims),
                "voxelToWorld": affine_lps,
            },
            "dtype": dtype,
            "sclSlope": 1.0,
            "sclIntercept": 0.0,
            "calMin": None,
            "calMax": None,
            "modality": "MR",
            "intensityUnit": "signal",
            "niftiFile": {
                "fileName": file_name,
                "assetId": asset_id,
                "sha256": nifti_sha,
                "byteLength": byte_length,
                "mediaType": "application/gzip",
                "compression": compression,
                "niftiVersion": nifti_version,
                "verifiedCornerMaxDeltaMm": 0.0,
                "verifiedExactVoxelParity": True,
            },
            "provenance": {
                "workspaceId": "ws-py-d4",
                "projectId": "proj-py-d4",
                "actorId": "py-user",
                "exportedAt": MOCK_TIME,
            },
        },
        "exportedAt": MOCK_TIME,
    }


def _load_fsl_bet_example_module() -> Any:
    example_path = Path(__file__).resolve().parents[1] / "examples" / "fsl_bet_external.py"
    spec = importlib.util.spec_from_file_location("fsl_bet_external", example_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_base_python_sdk_imports_zero_heavy_dependencies() -> None:
    """Base Python SDK must never import numpy, SimpleITK, or vtk upon import."""
    code = (
        "import sys; "
        "import medical_spatial; "
        "from medical_spatial import MedicalSpatialClient, ExportsAPI, ExportVolumeNiftiJobHandle; "
        "bad = [m for m in ('numpy', 'SimpleITK', 'vtk', 'vtkmodules') if m in sys.modules]; "
        "assert bad == [], f'Unexpected heavy imports: {bad}'; "
        "print('CLEAN')"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "CLEAN" in proc.stdout


def test_download_nifti_parses_real_core_schema_verifies_sha256_and_detects_corruption(
    tmp_path: Path,
) -> None:
    dims = (4, 4, 2)
    affine_lps = [
        1.0, 0.0, 0.0, -2.0,
        0.0, 1.0, 0.0, -2.0,
        0.0, 0.0, 2.0, -2.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    nifti_bytes = _make_nifti1_gz_bytes(dims, affine_lps, [250.0] * (4 * 4 * 2))
    nifti_sha = hashlib.sha256(nifti_bytes).hexdigest()

    corrupt_mode = {"corrupt": False}

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/v1/operations/export.volumeNifti":
            return httpx.Response(
                202,
                json={
                    "ok": True,
                    "operationId": "export.volumeNifti",
                    "operationVersion": "1.0.0",
                    "jobId": "job-exp-nifti-1",
                    "status": "queued",
                    "replayed": False,
                },
            )
        if req.url.path == "/v1/jobs/job-exp-nifti-1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "data": {
                        "schemaVersion": 1,
                        "jobId": "job-exp-nifti-1",
                        "workspaceId": "ws-py-d4",
                        "projectId": "proj-py-d4",
                        "actorId": "py-user",
                        "operationId": "export.volumeNifti",
                        "operationName": "export.volumeNifti",
                        "operationVersion": "1.0.0",
                        "status": "succeeded",
                        "result": _exact_export_volume_nifti_result(
                            export_id="exp-vol-1",
                            asset_id="asset-nifti-1",
                            file_name="volume.nii.gz",
                            nifti_sha=nifti_sha,
                            byte_length=len(nifti_bytes),
                            dims=dims,
                            affine_lps=affine_lps,
                            frame_id="frame-t1",
                        ),
                        "createdAt": MOCK_TIME,
                        "updatedAt": MOCK_TIME,
                        "completedAt": MOCK_TIME,
                    },
                },
            )
        if req.url.path == "/v1/assets/asset-nifti-1":
            body = nifti_bytes[:-1] + bytes([nifti_bytes[-1] ^ 0xFF]) if corrupt_mode["corrupt"] else nifti_bytes
            return httpx.Response(
                200,
                content=body,
                headers={
                    "content-type": "application/gzip",
                    "x-ms-asset-sha256": nifti_sha,
                },
            )
        raise AssertionError(f"Unexpected route {req.method} {req.url}")

    with MedicalSpatialClient(
        "http://127.0.0.1:43199",
        workspace_id="ws-py-d4",
        project_id="proj-py-d4",
        transport=httpx.MockTransport(handler),
    ) as client:
        project = client.projects.open("proj-py-d4")

        handle = project.export_volume_nifti("vol_t1@1", wait=False)
        assert isinstance(handle, ExportVolumeNiftiJobHandle)
        res = handle.result()
        assert res["exportId"] == "exp-vol-1"
        assert res["niftiVersion"] == "nifti-1"
        assert res["compression"] == "gzip"
        assert res["regularGrid"]["dimensionsXYZ"] == list(dims)
        assert res["regularGrid"]["dtype"] == "float32"

        dest = tmp_path / "t1_dl.nii.gz"
        dl = project.download_nifti("vol_t1@1", dest, chunk_size=128)
        assert dl["sha256Verified"] is True
        assert dl["sha256"] == nifti_sha
        assert dl["niftiVersion"] == "nifti-1"
        assert dl["compression"] == "gzip"
        assert dl["regularGrid"]["spatial"]["frameId"] == "frame-t1"
        assert dest.read_bytes() == nifti_bytes

        corrupt_mode["corrupt"] = True
        bad_dest = tmp_path / "corrupt.nii.gz"
        with pytest.raises(ValidationError) as exc_info:
            project.download_nifti("vol_t1@1", bad_dest)
        assert exc_info.value.code == "CORRUPT_ASSET"
        assert not bad_dest.exists()


def test_import_flirt_and_transform_point_with_source_target_artifacts(
    tmp_path: Path,
) -> None:
    seen_payloads: list[tuple[str, dict[str, Any]]] = []
    mat_file = tmp_path / "t2_to_t1_flirt.mat"
    mat_text = "1 0 0 2.5\n0 1 0 -3.0\n0 0 1 1.25\n0 0 0 1\n"
    mat_file.write_text(mat_text, encoding="utf-8")

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        seen_payloads.append((req.url.path, body))
        if req.url.path == "/v1/operations/spatial.importFlirtRegistration":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "operationId": "spatial.importFlirtRegistration",
                    "operationVersion": "1.0.0",
                    "replayed": False,
                    "receipt": {"operationId": "spatial.importFlirtRegistration"},
                    "data": {
                        "schemaVersion": 1,
                        "registration": {"id": "reg-flirt-1", "revision": 1},
                        "movingHandedness": "neurological",
                        "fixedHandedness": "radiological",
                        "xAxisFlipAppliedMoving": True,
                        "xAxisFlipAppliedFixed": False,
                        "matrixInverseMaxError": 1e-12,
                    },
                },
            )
        if req.url.path == "/v1/operations/spatial.transformPoint":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "operationId": "spatial.transformPoint",
                    "operationVersion": "1.0.0",
                    "data": {
                        "schemaVersion": 1,
                        "points": [
                            {
                                "index": 0,
                                "inputPointLPS": [1.0, 2.0, 3.0],
                                "transformedPointLPS": [3.5, -1.0, 4.25],
                                "roundtripPointLPS": [1.0, 2.0, 3.0],
                                "inverseErrorMm": 0.0,
                            }
                        ],
                    },
                },
            )
        raise AssertionError(f"Unexpected route {req.url}")

    with MedicalSpatialClient(
        "http://127.0.0.1:43199",
        workspace_id="ws-py-d4",
        project_id="proj-py-d4",
        transport=httpx.MockTransport(handler),
    ) as client:
        project = client.projects.open("proj-py-d4")
        reg = project.import_flirt_registration(
            "vol_t1@1",
            "vol_t2@1",
            matrix_path=mat_file,
            transform_type="rigid",
        )
        assert reg["registration"] == {"id": "reg-flirt-1", "revision": 1}
        assert seen_payloads[0][1]["input"]["flirtMatrixText"] == mat_text
        assert not contains_local_filesystem_path(json.dumps(seen_payloads[0][1]))

        tp = project.spatial.transform_point(
            [[1.0, 2.0, 3.0]],
            source_artifact="vol_t2@1",
            target_artifact="vol_t1@1",
            registration=reg["registration"],
        )
        assert tp["points"][0]["transformedPointLPS"] == [3.5, -1.0, 4.25]
        tp_in = seen_payloads[1][1]["input"]
        assert tp_in["sourceArtifact"] == {"id": "vol_t2", "revision": 1}
        assert tp_in["targetArtifact"] == {"id": "vol_t1", "revision": 1}
        assert tp_in["registration"] == {"id": "reg-flirt-1", "revision": 1}


def test_examples_fsl_bet_external_bridge_contract_parity_and_nan_guard(
    tmp_path: Path,
) -> None:
    mod = _load_fsl_bet_example_module()

    stub_bet = tmp_path / "stub_bet.py"
    stub_bet.write_text(
        """
import gzip, struct, sys
from pathlib import Path
in_path, out_prefix = sys.argv[1], sys.argv[2]
raw = Path(in_path).read_bytes()
buf = gzip.decompress(raw) if raw[:2] == b"\\x1f\\x8b" else raw
nx, ny, nz = struct.unpack_from("<3h", buf, 42)
vox_off = int(struct.unpack_from("<f", buf, 108)[0])
vals = struct.unpack_from(f"<{nx*ny*nz}f", buf, vox_off)
hdr = bytearray(buf[:352])
struct.pack_into("<h", hdr, 70, 2)  # uint8
struct.pack_into("<h", hdr, 72, 8)  # bitpix
struct.pack_into("<f", hdr, 108, 352.0)
struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
mask = bytes(1 if v > 100.0 else 0 for v in vals)
Path(out_prefix + "_mask.nii.gz").write_bytes(gzip.compress(bytes(hdr) + mask))
""",
        encoding="utf-8",
    )

    dims = (4, 4, 2)
    affine_lps = [
        1.0, 0.0, 0.0, -2.0,
        0.0, 1.0, 0.0, -2.0,
        0.0, 0.0, 2.0, -2.0,
        0.0, 0.0, 0.0, 1.0,
    ]
    voxels = [0.0 if i < 12 else 300.0 for i in range(32)]  # 20 brain voxels
    raw_compute_sha = hashlib.sha256(struct.pack("<32f", *voxels)).hexdigest()
    nifti_bytes = _make_nifti1_gz_bytes(dims, affine_lps, voxels)
    nifti_sha = hashlib.sha256(nifti_bytes).hexdigest()
    assert raw_compute_sha != nifti_sha

    staged_bytes_store: dict[str, bytes] = {}
    submitted_payloads: list[dict[str, Any]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/v1/artifacts/vol_t1/revisions/1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "data": {
                        "artifactRef": {"id": "vol_t1", "revision": 1},
                        "payload": {
                            "schemaVersion": 1,
                            "kind": "volume",
                            "rawBinarySha256": raw_compute_sha,
                            "regularGrid": {
                                "schemaVersion": 1,
                                "spatial": {
                                    "schemaVersion": 1,
                                    "kind": "patient",
                                    "frameId": "frame-bet",
                                    "coordinateSystem": "LPS",
                                    "unit": "mm",
                                },
                                "dimensionsXYZ": list(dims),
                                "voxelToWorld": affine_lps,
                                "storageOrder": "x-fastest",
                                "dtype": "float32",
                            },
                        },
                    },
                },
            )
        if req.url.path == "/v1/operations/export.volumeNifti":
            return httpx.Response(
                202,
                json={"ok": True, "operationId": "export.volumeNifti", "jobId": "job-e1", "status": "queued"},
            )
        if req.url.path == "/v1/jobs/job-e1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "data": {
                        "schemaVersion": 1,
                        "jobId": "job-e1",
                        "workspaceId": "ws-py-d4",
                        "projectId": "proj-py-d4",
                        "actorId": "py-user",
                        "operationId": "export.volumeNifti",
                        "operationName": "export.volumeNifti",
                        "operationVersion": "1.0.0",
                        "status": "succeeded",
                        "result": _exact_export_volume_nifti_result(
                            export_id="exp-bet-1",
                            asset_id="asset-bet-nii",
                            file_name="vol_t1.nii.gz",
                            nifti_sha=nifti_sha,
                            byte_length=len(nifti_bytes),
                            dims=dims,
                            affine_lps=affine_lps,
                            frame_id="frame-bet",
                        ),
                        "createdAt": MOCK_TIME,
                        "updatedAt": MOCK_TIME,
                        "completedAt": MOCK_TIME,
                    },
                },
            )
        if req.url.path == "/v1/assets/asset-bet-nii":
            return httpx.Response(
                200,
                content=nifti_bytes,
                headers={"content-type": "application/gzip", "x-ms-asset-sha256": nifti_sha},
            )
        if req.url.path == "/v1/uploads":
            return httpx.Response(
                201,
                json={"ok": True, "data": {"uploadSessionId": "up-bet-1", "expiresAt": MOCK_TIME}},
            )
        if req.url.path == "/v1/uploads/up-bet-1/files":
            staged_bytes_store["mask"] = bytes(req.content)
            return httpx.Response(
                201,
                json={
                    "ok": True,
                    "data": {
                        "file": {
                            "fileName": "fsl_bet_brain_mask.bin",
                            "sha256": hashlib.sha256(req.content).hexdigest(),
                            "byteLength": len(req.content),
                        }
                    },
                },
            )
        if req.url.path == "/v1/operations/algorithm.submitResult":
            body = json.loads(req.content.decode("utf-8"))
            submitted_payloads.append(body)
            return httpx.Response(
                202,
                json={"ok": True, "operationId": "algorithm.submitResult", "jobId": "job-sub-1", "status": "queued"},
            )
        if req.url.path == "/v1/jobs/job-sub-1":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "data": {
                        "schemaVersion": 1,
                        "jobId": "job-sub-1",
                        "workspaceId": "ws-py-d4",
                        "projectId": "proj-py-d4",
                        "actorId": "py-user",
                        "operationId": "algorithm.submitResult",
                        "operationName": "algorithm.submitResult",
                        "operationVersion": "1.0.0",
                        "status": "succeeded",
                        "result": {
                            "resultType": "derived-segmentation",
                            "publishedArtifact": {"id": "seg-bet-1", "revision": 1},
                            "publishedArtifactKind": "segmentation",
                            "segmentation": {"id": "seg-bet-1", "revision": 1},
                            "approvedHead": None,
                        },
                        "createdAt": MOCK_TIME,
                        "updatedAt": MOCK_TIME,
                        "completedAt": MOCK_TIME,
                    },
                },
            )
        raise AssertionError(f"Unexpected route {req.method} {req.url}")

    with MedicalSpatialClient(
        "http://127.0.0.1:43199",
        workspace_id="ws-py-d4",
        project_id="proj-py-d4",
        transport=httpx.MockTransport(handler),
    ) as client:
        res = mod.run_external_fsl_bet(
            client,
            project_id="proj-py-d4",
            volume="vol_t1@1",
            bet_command=(sys.executable, str(stub_bet)),
            fractional_intensity=0.5,
        )
        assert res["foregroundVoxels"] == 20
        assert res["segmentation"] == {"id": "seg-bet-1", "revision": 1}
        assert len(staged_bytes_store["mask"]) == 32
        assert sum(staged_bytes_store["mask"]) == 20

        sub_input = submitted_payloads[0]["input"]
        # Exact Core schema assertions: derived-segmentation, declaredAlgorithm.parameters, canonical compute digest
        assert sub_input["resultType"] == "derived-segmentation"
        assert sub_input["declaredAlgorithm"]["algorithmName"] == "fsl-bet"
        assert sub_input["declaredAlgorithm"]["parameters"]["bundled"] is False
        assert sub_input["declaredAlgorithm"]["parameters"]["nonCommercial"] is True
        assert sub_input["declaredInputs"]["sourceVolumeDigestSha256"] == raw_compute_sha
        assert not contains_local_filesystem_path(json.dumps(sub_input))

    # Also verify NaN affine mask fails closed in fsl_bet_external parser
    nan_hdr = bytearray(gzip.decompress(nifti_bytes))
    struct.pack_into("<f", nan_hdr, 292, float("nan"))
    nan_path = tmp_path / "nan_mask.nii"
    nan_path.write_bytes(bytes(nan_hdr))
    with pytest.raises(ValidationError) as exc_nan:
        mod._parse_nifti_mask_and_validate_grid(
            nan_path,
            {"dimensionsXYZ": list(dims), "voxelToWorld": affine_lps},
        )
    assert exc_nan.value.code == "SPATIAL_MISMATCH"


def test_live_core_download_nifti_and_fsl_bet_external_roundtrip(
    tmp_path: Path,
) -> None:
    """
    Live integration proof against a REAL Medical Spatial Core server + Python Spatial Worker:
      export.volumeNifti -> streaming SHA-256 download_nifti() -> external stub bet ->
      strict RegularGrid mask validation -> Core algorithm.submitResult (unapproved candidate).
    """
    if not SERVER_DIST.is_file():
        pytest.skip("Built apps/server/dist is required for live Core integration test.")

    env = dict(os.environ)
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(key, None)

    proc = subprocess.Popen(
        ["node", str(LIVE_SERVER_SCRIPT)],
        cwd=str(REPO_ROOT),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    try:
        assert proc.stdout is not None and proc.stdin is not None
        ready_line = proc.stdout.readline()
        assert ready_line, f"live_server exited early: {proc.stderr.read() if proc.stderr else ''}"
        info = json.loads(ready_line)
        assert info.get("ready") is True

        # Local Python stub `bet` producing a real uint8 brain mask from the downloaded NIfTI-1 (.nii.gz)
        # (marks voxels > 0 — matching the phantom's 480-voxel +80 solid block!)
        stub_bet = tmp_path / "live_stub_bet.py"
        stub_bet.write_text(
            """
import gzip, struct, sys
from pathlib import Path
in_path, out_prefix = sys.argv[1], sys.argv[2]
raw = Path(in_path).read_bytes()
buf = gzip.decompress(raw) if raw[:2] == b"\\x1f\\x8b" else raw
nx, ny, nz = struct.unpack_from("<3h", buf, 42)
dt = struct.unpack_from("<h", buf, 70)[0]
vox_off = int(struct.unpack_from("<f", buf, 108)[0])
slope, inter = struct.unpack_from("<2f", buf, 112)
if slope == 0.0:
    slope, inter = 1.0, 0.0
fmt = {4: "h", 16: "f", 2: "B"}[dt]
vals = struct.unpack_from(f"<{nx*ny*nz}{fmt}", buf, vox_off)
hdr = bytearray(buf[:352])
struct.pack_into("<h", hdr, 70, 2)  # uint8
struct.pack_into("<h", hdr, 72, 8)  # bitpix
struct.pack_into("<f", hdr, 108, 352.0)
struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
mask = bytes(1 if (v * slope + inter) > 0.0 else 0 for v in vals)
Path(out_prefix + "_mask.nii.gz").write_bytes(gzip.compress(bytes(hdr) + mask))
""",
            encoding="utf-8",
        )

        mod = _load_fsl_bet_example_module()
        with MedicalSpatialClient(
            info["baseUrl"],
            token=info["token"],
            workspace_id=info["workspaceId"],
            project_id=info["projectId"],
        ) as client:
            res = mod.run_external_fsl_bet(
                client,
                project_id=info["projectId"],
                volume=info["volumeRef"],
                bet_command=(sys.executable, str(stub_bet)),
                fractional_intensity=0.5,
            )
            assert res["foregroundVoxels"] == 480
            assert res["sourceVolumeDigestSha256"] == info["volumeAssetSha256"]
            published = res["publishedArtifact"]
            assert isinstance(published, dict)

            # Independently inspect submitted artifact in Core -> verify unapproved + non-bundled FSL parameters!
            project = client.projects.open(info["projectId"])
            inspected = project.algorithm.inspect_result(published)
            assert inspected["approvedHead"] is None
            assert inspected["isApproved"] is False
            declared = inspected["externalAlgorithmProvenance"]["callerDeclared"]
            assert declared["algorithmName"] == "fsl-bet"
            assert declared["parameters"]["bundled"] is False
            assert declared["parameters"]["nonCommercial"] is True
            assert declared["declaredInputs"]["sourceVolumeDigestSha256"] == info["volumeAssetSha256"]
            assert not contains_local_filesystem_path(json.dumps(inspected))
    finally:
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.write(json.dumps({"cmd": "SHUTDOWN"}) + "\n")
                proc.stdin.flush()
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
