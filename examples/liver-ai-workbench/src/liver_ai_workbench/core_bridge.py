"""Public-contract bridge to Medical Spatial Core (strictly via `medical-spatial` Python SDK).

Never accesses Core SQLite or internal files directly. Supports:
- Connecting to an existing Core service (`base_url` + `token`) OR launching an isolated local
  Core service via `node packages/cli/dist/index.js serve --port 0 --json`.
- Exporting any pinned Core volume revision to calibrated NIfTI (.nii.gz) with exact LPS->RAS+
  affine and HU rescaling.
- Importing calibrated NIfTI volumes (`nifti.importVolume`) and multi-object NIfTI masks
  (`nifti.importMask`) via scoped upload sessions.
- Batch-reconstructing all segments into formal VTK 3D `.msbg` / `.vtp` surfaces via
  `spatial.reconstruct` with adaptive smoothing/decimation so tiny lesions stay sharp.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

import numpy as np
from medical_spatial import MedicalSpatialClient

from .atlas_io import AtlasCaseData, nifti_bytes_from_zyx, write_nifti_from_zyx
from .bundle import BundleSurfaceRecord
from .models import PredictedMaskSpec

DTYPE_MAP: dict[str, np.dtype[Any]] = {
    "int16": np.dtype("<i2"),
    "uint16": np.dtype("<u2"),
    "float32": np.dtype("<f4"),
    "uint8": np.dtype("<u1"),
}

DEFAULT_REPO_ROOT = Path(__file__).resolve().parents[4]


@dataclass(frozen=True)
class SurfaceStylePreset:
    segment_id: str
    label: str
    group: str  # "reference" | "prediction" | "couinaud" | "lesion"
    role: str
    color_rgb: tuple[int, int, int]
    opacity_3d: float
    visible_3d: bool
    couinaud_index: int | None = None


def _run_core_job(
    project: Any,
    operation_id: str,
    input_data: dict[str, Any],
    *,
    idempotency_key: str | None = None,
    timeout_s: float = 300.0,
) -> dict[str, Any]:
    key = idempotency_key or f"liver-ai-{operation_id.replace('.', '-')}-{uuid.uuid4().hex[:10]}"
    res = project.execute_operation(
        operation_id,
        input_data,
        idempotency_key=key,
        timeout_s=min(timeout_s, 120.0),
    )
    job_id: str | None = None
    if isinstance(res.get("jobId"), str):
        job_id = res["jobId"]
    elif isinstance(res.get("job"), dict) and isinstance(res["job"].get("jobId"), str):
        job_info = res["job"]
        if job_info.get("status") == "succeeded" and isinstance(job_info.get("result"), dict):
            return dict(job_info["result"])
        job_id = job_info["jobId"]

    if job_id is not None:
        completed = project.client.jobs.wait(
            job_id,
            workspace_id=project.workspace_id,
            timeout_s=timeout_s,
            raise_on_failure=True,
        )
        return dict(completed["result"])
    if isinstance(res.get("data"), dict):
        return dict(res["data"])
    return dict(res)


class ManagedCoreServer:
    """Context manager that starts an isolated Medical Spatial Core service on an ephemeral port."""

    def __init__(
        self,
        workspace_dir: str | Path,
        *,
        repo_root: str | Path | None = None,
        cli_token: str | None = None,
        web: bool = False,
        allowed_embed_origins: Sequence[str] = (),
        startup_timeout_s: float = 45.0,
    ) -> None:
        self.workspace_dir = Path(workspace_dir).expanduser().resolve()
        self.repo_root = Path(repo_root).expanduser().resolve() if repo_root else DEFAULT_REPO_ROOT
        self.cli_token = cli_token or f"liver-ai-cli-{secrets.token_hex(12)}"
        self.web = web
        self.allowed_embed_origins = list(allowed_embed_origins)
        self.startup_timeout_s = startup_timeout_s

        self._proc: subprocess.Popen[str] | None = None
        self.base_url: str = ""
        self.workspace_id: str = ""
        self.service_id: str = ""

    def start(self) -> dict[str, Any]:
        node_bin = shutil.which("node")
        if not node_bin:
            raise RuntimeError("Node.js 24 is required on PATH to auto-launch Medical Spatial Core.")
        cli_entry = self.repo_root / "packages" / "cli" / "dist" / "index.js"
        server_entry = self.repo_root / "apps" / "server" / "dist" / "index.js"
        if not cli_entry.is_file() or not server_entry.is_file():
            raise RuntimeError(
                "Medical Spatial Core is not built yet. Run `pnpm build` in the repository root first."
            )

        self.workspace_dir.mkdir(parents=True, exist_ok=True)
        cmd = [
            node_bin,
            str(cli_entry),
            "serve",
            "--workspace",
            str(self.workspace_dir),
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--cli-token",
            self.cli_token,
            "--server-entry",
            str(server_entry),
            "--json",
        ]
        if self.web:
            web_dir = self.repo_root / "apps" / "studio" / "dist"
            if web_dir.is_dir():
                cmd.extend(["--web", "--web-dir", str(web_dir)])
        if self.allowed_embed_origins:
            cmd.extend(["--allowed-embed-origins", ",".join(self.allowed_embed_origins)])

        # Clear outbound proxy variables for local loopback stability
        env = dict(os.environ)
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
            env.pop(key, None)

        self._proc = subprocess.Popen(
            cmd,
            cwd=str(self.repo_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )

        deadline = time.monotonic() + self.startup_timeout_s
        ready: dict[str, Any] | None = None
        assert self._proc.stdout is not None
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                stderr_txt = self._proc.stderr.read() if self._proc.stderr else ""
                raise RuntimeError(
                    f"Medical Spatial Core exited early (code={self._proc.returncode}): {stderr_txt.strip()}"
                )
            line = self._proc.stdout.readline()
            if not line:
                time.sleep(0.05)
                continue
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                continue
            if "baseUrl" in parsed and "workspaceId" in parsed:
                ready = parsed
                break

        if ready is None:
            self.stop()
            raise TimeoutError(f"Timed out waiting {self.startup_timeout_s}s for Medical Spatial Core startup.")

        self.base_url = str(ready["baseUrl"])
        self.workspace_id = str(ready["workspaceId"])
        self.service_id = str(ready.get("serviceId", ""))
        return ready

    def connect(self, *, project_id: str | None = None, timeout_s: float = 120.0) -> MedicalSpatialClient:
        if not self.base_url:
            raise RuntimeError("ManagedCoreServer has not been started.")
        return MedicalSpatialClient(
            self.base_url,
            token=self.cli_token,
            workspace_id=self.workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )

    def stop(self) -> None:
        if self._proc is None:
            return
        proc = self._proc
        self._proc = None
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        finally:
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()

    def __enter__(self) -> ManagedCoreServer:
        self.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.stop()


class CoreSessionContext:
    """Connect to an already-running Studio Core (via MS_LIVE_CORE_* env) or auto-start an isolated Core."""

    def __init__(self, workspace_dir: str | Path) -> None:
        self.workspace_dir = Path(workspace_dir).expanduser().resolve()
        self._managed: ManagedCoreServer | None = None
        self.base_url: str = ""
        self.workspace_id: str = ""
        self._token: str = ""

    def __enter__(self) -> CoreSessionContext:
        live_url = os.environ.get("MS_LIVE_CORE_URL", "").strip()
        live_token = os.environ.get("MS_LIVE_CORE_TOKEN", "").strip()
        live_ws = os.environ.get("MS_LIVE_CORE_WORKSPACE_ID", "").strip()
        if live_url and live_token and live_ws:
            self.base_url = live_url.rstrip("/")
            self._token = live_token
            self.workspace_id = live_ws
            return self
        self._managed = ManagedCoreServer(self.workspace_dir)
        self._managed.start()
        self.base_url = self._managed.base_url
        self._token = self._managed.cli_token
        self.workspace_id = self._managed.workspace_id
        return self

    def connect(self, *, project_id: str | None = None, timeout_s: float = 240.0) -> MedicalSpatialClient:
        return MedicalSpatialClient(
            self.base_url,
            token=self._token,
            workspace_id=self.workspace_id,
            project_id=project_id,
            timeout_s=timeout_s,
        )

    def __exit__(self, *_exc: object) -> None:
        if self._managed is not None:
            self._managed.stop()
            self._managed = None


def ensure_project(client: MedicalSpatialClient, project_id: str, name: str) -> Any:
    """Open an existing Core project or create it idempotently."""
    listed = client.projects.list(limit=200)
    existing_ids = {p["projectId"] for p in listed.get("projects", [])}
    if project_id not in existing_ids:
        client.projects.create(name, project_id=project_id, idempotency_key=f"ensure-proj-{project_id}")
    return client.projects.open(project_id)


def fetch_volume_as_nifti(
    project: Any,
    volume_ref: str | dict[str, Any],
    output_path: str | Path,
) -> tuple[Path, np.ndarray, np.ndarray]:
    """Download a pinned Core volume revision's compute array and write a calibrated NIfTI (.nii.gz)."""
    rev = project.artifacts.inspect(volume_ref)
    payload = rev["payload"]
    grid = payload.get("regularGrid") or payload.get("grid")
    if not isinstance(grid, dict):
        raise ValueError("Core volume artifact is missing regularGrid metadata.")

    nx, ny, nz = (int(grid["dimensionsXYZ"][0]), int(grid["dimensionsXYZ"][1]), int(grid["dimensionsXYZ"][2]))
    dtype_name = str(grid["dtype"])
    if dtype_name not in DTYPE_MAP:
        raise ValueError(f"Unsupported volume dtype '{dtype_name}'.")
    voxel_to_world_lps = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))

    compute_asset_id = str(payload["computeAssetId"])
    asset_res = project.assets.read(compute_asset_id)
    if not asset_res.sha256_verified:
        raise RuntimeError(f"SHA-256 verification failed for volume compute asset '{compute_asset_id}'.")

    raw = np.frombuffer(asset_res.data, dtype=DTYPE_MAP[dtype_name]).reshape((nz, ny, nx))

    # Apply HU rescaling (per-slice if non-uniform, or uniform slope/intercept)
    slices_meta = payload.get("slices")
    if isinstance(slices_meta, list) and len(slices_meta) == nz:
        slopes = np.array([float(s.get("rescaleSlope", 1.0)) for s in slices_meta], dtype=np.float32)[:, None, None]
        intercepts = np.array([float(s.get("rescaleIntercept", 0.0)) for s in slices_meta], dtype=np.float32)[:, None, None]
        if np.any(slopes != 1.0) or np.any(intercepts != 0.0):
            scaled = np.rint(raw.astype(np.float32) * slopes + intercepts).astype(np.int16)
        else:
            scaled = raw.copy()
    else:
        slope = float(payload.get("rescaleSlope", 1.0))
        intercept = float(payload.get("rescaleIntercept", 0.0))
        if slope != 1.0 or intercept != 0.0:
            scaled = np.rint(raw.astype(np.float32) * slope + intercept).astype(np.int16)
        else:
            scaled = raw.copy()

    out = write_nifti_from_zyx(scaled, voxel_to_world_lps, output_path)
    return out, scaled, voxel_to_world_lps


def import_volume_nifti_to_core(
    project: Any,
    nifti_path_or_bytes: Path | bytes,
    *,
    file_name: str = "ct_volume.nii.gz",
    name: str = "CT Volume",
    intensity_unit: str = "HU",
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    """Upload a calibrated NIfTI CT volume to Core via `nifti.importVolume`."""
    raw_bytes = (
        nifti_path_or_bytes.read_bytes()
        if isinstance(nifti_path_or_bytes, Path)
        else bytes(nifti_path_or_bytes)
    )
    upload = project.uploads.create_session()
    upload_id = str(upload["uploadSessionId"])
    project.uploads.stage_file(upload_id, file_name, raw_bytes, media_type="application/gzip")
    return _run_core_job(
        project,
        "nifti.importVolume",
        {
            "source": {"kind": "upload", "uploadId": upload_id, "fileName": file_name},
            "name": name,
            "intensityUnit": intensity_unit,
        },
        idempotency_key=idempotency_key,
    )


def import_masks_to_core(
    project: Any,
    volume_ref: dict[str, Any],
    masks: Sequence[PredictedMaskSpec],
    *,
    name: str,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    """Stage multiple binary or multi-label NIfTI masks and commit them atomically via `nifti.importMask`."""
    non_empty = [m for m in masks if m.voxel_count > 0]
    if not non_empty:
        raise ValueError("No non-empty masks to import into Medical Spatial Core.")

    upload = project.uploads.create_session()
    upload_id = str(upload["uploadSessionId"])

    staged_files: set[str] = set()
    segment_inputs: list[dict[str, Any]] = []
    for idx, mask in enumerate(non_empty, start=1):
        fname = mask.nifti_path.name
        if fname not in staged_files:
            project.uploads.stage_file(
                upload_id,
                fname,
                mask.nifti_path.read_bytes(),
                media_type="application/gzip",
            )
            staged_files.add(fname)
        seg_spec: dict[str, Any] = {
            "segmentId": mask.segment_id,
            "segmentNumber": idx,
            "label": mask.label,
            "fileName": fname,
        }
        if mask.label_value is not None:
            seg_spec["labelValue"] = int(mask.label_value)
        segment_inputs.append(seg_spec)

    return _run_core_job(
        project,
        "nifti.importMask",
        {
            "referenceVolume": volume_ref,
            "source": {"kind": "upload", "uploadId": upload_id},
            "name": name,
            "segments": segment_inputs,
        },
        idempotency_key=idempotency_key,
        timeout_s=300.0,
    )


def reconstruct_segmentation_surfaces(
    project: Any,
    segmentation_ref: dict[str, Any],
    style_presets: dict[str, SurfaceStylePreset],
    *,
    key_prefix: str = "",
) -> list[BundleSurfaceRecord]:
    """Batch-reconstruct every non-empty segment in a Core segmentation into formal VTK MSBG surfaces."""
    inspected = project.segmentations.inspect(segmentation_ref)
    records: list[BundleSurfaceRecord] = []

    for seg in inspected.get("segments", []):
        seg_id = str(seg["segmentId"])
        vox_count = int(seg.get("voxelCount", 0))
        if vox_count <= 0:
            continue

        preset = style_presets.get(seg_id)
        label = preset.label if preset else str(seg.get("label", seg_id))
        group = preset.group if preset else "prediction"
        role = preset.role if preset else "structure"
        color_rgb = preset.color_rgb if preset else (211, 114, 81)
        opacity_3d = preset.opacity_3d if preset else 0.85
        visible_3d = preset.visible_3d if preset else True
        couinaud_index = preset.couinaud_index if preset else None

        # Adaptive VTK smoothing + decimation: smooth large organs/vessels cleanly while keeping tiny lesions crisp
        if role == "liver" or vox_count > 120_000:
            smooth_iters, pass_band, decimate = 14, 0.08, 0.55
        elif role == "couinaud" or vox_count > 30_000:
            smooth_iters, pass_band, decimate = 10, 0.08, 0.45
        elif role in ("portal", "hepatic", "vessels") or vox_count > 3_000:
            smooth_iters, pass_band, decimate = 8, 0.1, 0.25
        else:
            smooth_iters, pass_band, decimate = 4, 0.12, 0.0

        recon = _run_core_job(
            project,
            "spatial.reconstruct",
            {
                "segmentation": segmentation_ref,
                "segmentId": seg_id,
                "meshRole": "formal",
                "smoothingIterations": smooth_iters,
                "smoothingPassBand": pass_band,
                "decimationTargetReduction": decimate,
                "includeVtp": True,
                "includeBrowserBinary": True,
                "name": f"{label} 3D Surface",
            },
            timeout_s=240.0,
        )

        bin_ref = recon.get("binaryGeometryAssetRef")
        if not bin_ref or recon.get("isEmpty"):
            continue
        asset = project.assets.read(bin_ref["assetId"])
        if not asset.sha256_verified:
            raise RuntimeError(f"MSBG SHA-256 verification failed for segment '{seg_id}'.")

        rec_key = f"{key_prefix}{seg_id}".replace("/", "_")
        records.append(
            BundleSurfaceRecord(
                key=rec_key,
                segment_id=seg_id,
                label=label,
                group=group,
                role=role,
                color_rgb=color_rgb,
                opacity_3d=opacity_3d,
                visible_3d=visible_3d,
                msbg_bytes=asset.data,
                mesh_ref=recon.get("mesh"),
                volume_ml=float(recon.get("sourceMaskVolumeMl", 0.0)),
                voxel_count=int(recon.get("sourceMaskVoxelCount", vox_count)),
                triangle_count=int(recon.get("triangleCount", 0)),
                vertex_count=int(recon.get("vertexCount", 0)),
                bounds_lps=recon.get("boundsLPS"),
                couinaud_index=couinaud_index,
            )
        )

    return records


def import_atlas_reference_to_core(
    project: Any,
    case: AtlasCaseData,
    work_dir: Path,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, SurfaceStylePreset]]:
    """Import a Liver Atlas case's CT + Reference anatomical segmentation into Core."""
    work_dir.mkdir(parents=True, exist_ok=True)
    ct_bytes = nifti_bytes_from_zyx(case.ct_hu_zyx, case.voxel_to_world_lps, dtype=np.int16)
    vol_res = import_volume_nifti_to_core(
        project,
        ct_bytes,
        file_name=f"{case.case_id}_ct.nii.gz",
        name=f"Liver Atlas {case.case_id} CT",
    )
    volume_ref = dict(vol_res["volume"])

    ref_specs: list[PredictedMaskSpec] = []
    presets: dict[str, SurfaceStylePreset] = {}

    anatomical = [
        ("ref-liver", "Liver (Ref)", "liver", (211, 114, 81), 0.22, True, case.ref_liver),
        ("ref-portal", "Portal Vein (Ref)", "portal", (229, 77, 102), 0.96, True, case.ref_portal),
        ("ref-hepatic", "Hepatic Vein (Ref)", "hepatic", (66, 158, 255), 0.96, True, case.ref_hepatic),
        ("ref-tumor", "Tumor Union (Ref)", "tumor", (255, 202, 64), 1.0, True, case.ref_tumor_union),
        ("ref-remnant", "Planned Remnant (Ref)", "remnant", (45, 212, 191), 0.32, False, case.planned_remnant),
    ]
    seg_num = 1
    for seg_id, label, role, color, opacity, visible, arr in anatomical:
        vox = int(np.count_nonzero(arr))
        if vox == 0:
            continue
        p = work_dir / f"{seg_id.replace('-', '_')}.nii.gz"
        write_nifti_from_zyx(arr.astype(np.uint8), case.voxel_to_world_lps, p, dtype=np.uint8)
        ref_specs.append(
            PredictedMaskSpec(
                segment_id=seg_id,
                segment_number=seg_num,
                label=label,
                role=role,
                color_rgb=color,
                default_opacity_3d=opacity,
                default_visible_3d=visible,
                nifti_path=p,
                voxel_count=vox,
            )
        )
        presets[seg_id] = SurfaceStylePreset(
            segment_id=seg_id,
            label=label,
            group="reference",
            role=role,
            color_rgb=color,
            opacity_3d=opacity,
            visible_3d=visible,
        )
        seg_num += 1

    seg_res = import_masks_to_core(
        project,
        volume_ref,
        ref_specs,
        name=f"Liver Atlas {case.case_id} Reference Anatomy",
    )
    return volume_ref, dict(seg_res["segmentation"]), presets
