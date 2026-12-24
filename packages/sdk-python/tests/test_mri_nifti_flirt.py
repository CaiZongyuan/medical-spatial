from __future__ import annotations

import gzip
import hashlib
import importlib.util
import json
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
    # Convert LPS -> RAS+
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


def test_download_nifti_streams_and_verifies_sha256_and_detects_corruption(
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
                        "result": {
                            "schemaVersion": 1,
                            "exportId": "exp-vol-1",
                            "format": "nifti-volume-v1",
                            "compression": "gzip",
                            "niftiVersion": "nifti-1",
                            "sourceVolume": {"id": "vol_t1", "revision": 1},
                            "regularGrid": {
                                "schemaVersion": 1,
                                "spatial": {
                                    "schemaVersion": 1,
                                    "kind": "patient",
                                    "frameId": "frame-t1",
                                    "coordinateSystem": "LPS",
                                    "unit": "mm",
                                },
                                "dimensionsXYZ": list(dims),
                                "voxelToWorld": affine_lps,
                                "storageOrder": "x-fastest",
                                "dtype": "float32",
                            },
                            "files": [
                                {
                                    "fileName": "volume.nii.gz",
                                    "role": "nifti-volume",
                                    "mediaType": "application/gzip",
                                    "asset": {
                                        "assetId": "asset-nifti-1",
                                        "sha256": nifti_sha,
                                        "byteLength": len(nifti_bytes),
                                    },
                                }
                            ],
                        },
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

        # Async handle mode
        handle = project.export_volume_nifti("vol_t1@1", wait=False)
        assert isinstance(handle, ExportVolumeNiftiJobHandle)
        res = handle.result()
        assert res["exportId"] == "exp-vol-1"

        # Streaming SHA-256-verified download_nifti
        dest = tmp_path / "t1_dl.nii.gz"
        dl = project.download_nifti("vol_t1@1", dest, chunk_size=128)
        assert dl["sha256Verified"] is True
        assert dl["sha256"] == nifti_sha
        assert dest.read_bytes() == nifti_bytes

        # Corruption detection must fail closed and leave no partial target file
        corrupt_mode["corrupt"] = True
        bad_dest = tmp_path / "corrupt.nii.gz"
        with pytest.raises(ValidationError) as exc_info:
            project.download_nifti("vol_t1@1", bad_dest)
        assert exc_info.value.code == "CORRUPT_ASSET"
        assert not bad_dest.exists()


def test_import_flirt_registration_reads_local_mat_without_leaking_path(
    tmp_path: Path,
) -> None:
    seen_payloads: list[dict[str, Any]] = []
    mat_file = tmp_path / "t2_to_t1_flirt.mat"
    mat_text = "1 0 0 2.5\n0 1 0 -3.0\n0 0 1 1.25\n0 0 0 1\n"
    mat_file.write_text(mat_text, encoding="utf-8")

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/v1/operations/spatial.importFlirtRegistration"
        body = json.loads(req.content.decode("utf-8"))
        seen_payloads.append(body)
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
        assert reg["movingHandedness"] == "neurological"

        # Ensure ONLY matrix text was sent to Core — ZERO local filesystem paths!
        sent = seen_payloads[0]
        assert sent["input"]["flirtMatrixText"] == mat_text
        assert not contains_local_filesystem_path(json.dumps(sent))


def test_examples_fsl_bet_external_bridge_end_to_end_with_stub_bet(
    tmp_path: Path,
) -> None:
    example_path = Path(__file__).resolve().parents[1] / "examples" / "fsl_bet_external.py"
    spec = importlib.util.spec_from_file_location("fsl_bet_external", example_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    # Create deterministic local Python stub `bet` script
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
    nifti_bytes = _make_nifti1_gz_bytes(dims, affine_lps, voxels)
    nifti_sha = hashlib.sha256(nifti_bytes).hexdigest()

    staged_bytes_store: dict[str, bytes] = {}
    submitted_payloads: list[dict[str, Any]] = []

    def handler(req: httpx.Request) -> httpx.Response:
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
                        "result": {
                            "schemaVersion": 1,
                            "exportId": "exp-bet-1",
                            "compression": "gzip",
                            "niftiVersion": "nifti-1",
                            "sourceVolume": {"id": "vol_t1", "revision": 1},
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
                            "files": [
                                {
                                    "fileName": "vol_t1.nii.gz",
                                    "role": "nifti-volume",
                                    "mediaType": "application/gzip",
                                    "asset": {
                                        "assetId": "asset-bet-nii",
                                        "sha256": nifti_sha,
                                        "byteLength": len(nifti_bytes),
                                    },
                                }
                            ],
                        },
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
                            "resultType": "derived-segmentation-set",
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
        assert sub_input["declaredAlgorithm"]["algorithmName"] == "fsl-bet"
        assert sub_input["declaredAlgorithm"]["params"]["bundled"] is False
        assert sub_input["declaredAlgorithm"]["params"]["nonCommercial"] is True
        assert not contains_local_filesystem_path(json.dumps(sub_input))
