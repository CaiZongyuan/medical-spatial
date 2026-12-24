#!/usr/bin/env python3
"""
Standalone license-isolated external FSL BET bridge built on the public Medical Spatial Python SDK.

License boundary:
  FSL (FMRIB Software Library) is non-commercial academic software and is NEVER bundled into
  Medical Spatial Core or its Python spatial worker. This example runs a user-installed external
  `bet` binary (native Linux/macOS or Windows WSL2 `wsl -- bet`) outside Core and submits the
  resulting binary brain mask back via `algorithm.submitResult` as an UNAPPROVED candidate
  (`approvedHead: null`) ready for human clinical review.

Flow:
  1. Fetch pinned volume revision metadata (`regularGrid` + canonical raw compute binary SHA-256).
  2. Download pinned MRI volume via streaming SHA-256-verified `project.download_nifti(...)`.
  3. Invoke external `bet` with `subprocess.run(..., shell=False)` in an isolated temp dir.
  4. Parse & strictly validate the output NIfTI brain mask header against the exact input
     `RegularGrid` (magic bytes, xyzt_units, finite invertible qform/sform consistency, physical
     corner distance <= 1e-3 mm — NEVER silently resample!).
  5. Submit the validated binary mask via `project.algorithm.submit_result(...)` (`derived-segmentation`)
     with non-commercial FSL provenance in `declaredAlgorithm.parameters` and ZERO local paths leaked.
  6. Always clean up the temporary working directory in `finally`.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import uuid
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from medical_spatial import ArtifactRef, MedicalSpatialClient, ValidationError

FSL_NON_COMMERCIAL_LICENSE_NOTICE = (
    "External user-installed FSL BET (FMRIB Software Library, non-commercial academic license; "
    "not bundled with Medical Spatial Core)."
)

_CORNER_TOLERANCE_MM = 1e-3
_MAX_DECOMPRESSED_MASK_BYTES = 512 * 1024 * 1024
_NIFTI2_MAGIC = b"n+2\x00\r\n\x1a\n"
_SPATIAL_UNIT_SCALE_TO_MM: dict[int, float] = {
    1: 1000.0,  # meters
    2: 1.0,     # millimeters
    3: 0.001,   # micrometers
}


def windows_path_to_wsl(win_path: str | os.PathLike[str]) -> str:
    """Convert a Windows drive path (<drive>:/dir/file) to /mnt/<drive>/dir/file for WSL2 `wsl bet`."""
    raw = str(win_path).replace("\\", "/")
    match = re.match(r"^([A-Za-z]):/(.*)$", raw)
    if match:
        drive = match.group(1).lower()
        rest = match.group(2)
        return f"/mnt/{drive}/{rest}"
    return raw


def _read_nifti_bytes_bounded(path: Path) -> bytes:
    """Read raw or gzip-compressed NIfTI bytes with an explicit decompressed size cap (gzip bomb guard)."""
    raw = path.read_bytes()
    if len(raw) >= 2 and raw[0] == 0x1F and raw[1] == 0x8B:
        chunks: list[bytes] = []
        total = 0
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(raw), mode="rb") as gz:
                while True:
                    chunk = gz.read(262_144)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > _MAX_DECOMPRESSED_MASK_BYTES:
                        raise ValidationError(
                            "Decompressed external BET NIfTI mask exceeds maximum safety size limit.",
                            code="CORRUPT_ASSET",
                            http_status=422,
                            operation_id="algorithm.submitResult",
                        )
                    chunks.append(chunk)
        except ValidationError:
            raise
        except OSError as exc:
            raise ValidationError(
                "External BET output gzip stream is corrupt.",
                code="CORRUPT_ASSET",
                http_status=422,
                operation_id="algorithm.submitResult",
            ) from exc
        return b"".join(chunks)
    if len(raw) > _MAX_DECOMPRESSED_MASK_BYTES:
        raise ValidationError(
            "External BET NIfTI mask exceeds maximum safety size limit.",
            code="CORRUPT_ASSET",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    return raw


def _ras_to_lps(ras_affine: Sequence[float]) -> list[float]:
    return [
        -ras_affine[0], -ras_affine[1], -ras_affine[2], -ras_affine[3],
        -ras_affine[4], -ras_affine[5], -ras_affine[6], -ras_affine[7],
        ras_affine[8], ras_affine[9], ras_affine[10], ras_affine[11],
        0.0, 0.0, 0.0, 1.0,
    ]


def _assert_finite_invertible_affine(mat: Sequence[float], label: str) -> None:
    if len(mat) != 16 or any(not math.isfinite(float(v)) for v in mat):
        raise ValidationError(
            f"External BET mask {label} contains non-finite affine entries.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    det = (
        mat[0] * (mat[5] * mat[10] - mat[6] * mat[9])
        - mat[1] * (mat[4] * mat[10] - mat[6] * mat[8])
        + mat[2] * (mat[4] * mat[9] - mat[5] * mat[8])
    )
    if not math.isfinite(det) or abs(det) <= 1e-12:
        raise ValidationError(
            f"External BET mask {label} affine is singular or degenerate.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )


def _apply_affine(mat: Sequence[float], x: float, y: float, z: float) -> tuple[float, float, float]:
    return (
        mat[0] * x + mat[1] * y + mat[2] * z + mat[3],
        mat[4] * x + mat[5] * y + mat[6] * z + mat[7],
        mat[8] * x + mat[9] * y + mat[10] * z + mat[11],
    )


def _max_corner_delta_mm(
    mat_a: Sequence[float],
    mat_b: Sequence[float],
    dims_xyz: Sequence[int],
) -> float:
    max_cx = max(1, int(dims_xyz[0]) - 1)
    max_cy = max(1, int(dims_xyz[1]) - 1)
    max_cz = max(1, int(dims_xyz[2]) - 1)
    max_delta = 0.0
    for cx in (0, max_cx):
        for cy in (0, max_cy):
            for cz in (0, max_cz):
                ax, ay, az = _apply_affine(mat_a, float(cx), float(cy), float(cz))
                bx, by, bz = _apply_affine(mat_b, float(cx), float(cy), float(cz))
                dist = math.sqrt((ax - bx) ** 2 + (ay - by) ** 2 + (az - bz) ** 2)
                if not math.isfinite(dist):
                    return float("nan")
                if dist > max_delta:
                    max_delta = dist
    return max_delta


def _quaternion_to_ras_affine(
    quatern_b: float,
    quatern_c: float,
    quatern_d: float,
    qoffset_x: float,
    qoffset_y: float,
    qoffset_z: float,
    pixdim: Sequence[float],
    unit_scale: float,
) -> list[float]:
    if (
        any(not math.isfinite(v) for v in (quatern_b, quatern_c, quatern_d, qoffset_x, qoffset_y, qoffset_z))
        or any(not math.isfinite(v) for v in pixdim[:4])
        or pixdim[1] <= 0.0
        or pixdim[2] <= 0.0
        or pixdim[3] <= 0.0
    ):
        raise ValidationError(
            "External BET mask has non-finite or non-positive qform/pixdim calibration.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    norm_sq = quatern_b * quatern_b + quatern_c * quatern_c + quatern_d * quatern_d
    if not math.isfinite(norm_sq) or norm_sq > 1.0 + 1e-6:
        raise ValidationError(
            "External BET mask has an invalid qform quaternion.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    qfac = -1.0 if pixdim[0] < 0.0 else 1.0
    b, c, d = quatern_b, quatern_c, quatern_d
    a = math.sqrt(max(0.0, 1.0 - norm_sq))
    r00 = a * a + b * b - c * c - d * d
    r01 = 2.0 * (b * c - a * d)
    r02 = 2.0 * (b * d + a * c)
    r10 = 2.0 * (b * c + a * d)
    r11 = a * a + c * c - b * b - d * d
    r12 = 2.0 * (c * d - a * b)
    r20 = 2.0 * (b * d - a * c)
    r21 = 2.0 * (c * d + a * b)
    r22 = a * a + d * d - b * b - c * c
    sx = pixdim[1] * unit_scale
    sy = pixdim[2] * unit_scale
    sz = pixdim[3] * qfac * unit_scale
    return [
        r00 * sx, r01 * sy, r02 * sz, qoffset_x * unit_scale,
        r10 * sx, r11 * sy, r12 * sz, qoffset_y * unit_scale,
        r20 * sx, r21 * sy, r22 * sz, qoffset_z * unit_scale,
        0.0, 0.0, 0.0, 1.0,
    ]


def _parse_nifti_mask_and_validate_grid(
    mask_path: Path,
    expected_grid: Mapping[str, Any],
) -> tuple[bytes, int]:
    """
    Pure-Python (zero numpy/SimpleITK) NIfTI-1/2 binary mask parser that enforces exact
    `RegularGrid` parity against `expected_grid` (failing closed on any mismatch).
    Returns `(raw_u8_zyx_bytes, foreground_voxel_count)`.
    """
    raw = _read_nifti_bytes_bounded(mask_path)
    if len(raw) < 348:
        raise ValidationError(
            "External BET output is not a valid NIfTI file.",
            code="UNSUPPORTED_FORMAT",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    sizeof_le = struct.unpack_from("<i", raw, 0)[0]
    sizeof_be = struct.unpack_from(">i", raw, 0)[0]
    if sizeof_le == 348:
        endian, nifti_ver = "<", 1
    elif sizeof_be == 348:
        endian, nifti_ver = ">", 1
    elif sizeof_le == 540:
        endian, nifti_ver = "<", 2
    elif sizeof_be == 540:
        endian, nifti_ver = ">", 2
    else:
        raise ValidationError(
            "External BET output has an unrecognized NIfTI header size.",
            code="UNSUPPORTED_FORMAT",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    if nifti_ver == 1:
        if raw[344:348] != b"n+1\x00":
            raise ValidationError(
                "External BET mask has invalid NIfTI-1 magic bytes.",
                code="UNSUPPORTED_FORMAT",
                http_status=422,
                operation_id="algorithm.submitResult",
            )
        dim = struct.unpack_from(f"{endian}8h", raw, 40)
        datatype = struct.unpack_from(f"{endian}h", raw, 70)[0]
        pixdim = struct.unpack_from(f"{endian}8f", raw, 76)
        raw_vox_offset = struct.unpack_from(f"{endian}f", raw, 108)[0]
        scl_slope, scl_inter = struct.unpack_from(f"{endian}2f", raw, 112)
        xyzt_units = raw[123]
        qform_code, sform_code = struct.unpack_from(f"{endian}2h", raw, 252)
        qb, qc, qd, qx, qy, qz = struct.unpack_from(f"{endian}6f", raw, 256)
        srow = struct.unpack_from(f"{endian}12f", raw, 280)
        min_hdr = 348
    else:
        if len(raw) < 540:
            raise ValidationError(
                "Truncated NIfTI-2 mask header.",
                code="UNSUPPORTED_FORMAT",
                http_status=422,
                operation_id="algorithm.submitResult",
            )
        if raw[4:12] != _NIFTI2_MAGIC:
            raise ValidationError(
                "External BET mask has invalid NIfTI-2 magic bytes.",
                code="UNSUPPORTED_FORMAT",
                http_status=422,
                operation_id="algorithm.submitResult",
            )
        datatype = struct.unpack_from(f"{endian}h", raw, 12)[0]
        dim = struct.unpack_from(f"{endian}8q", raw, 16)
        pixdim = struct.unpack_from(f"{endian}8d", raw, 104)
        raw_vox_offset = float(struct.unpack_from(f"{endian}q", raw, 168)[0])
        scl_slope, scl_inter = struct.unpack_from(f"{endian}2d", raw, 176)
        qform_code, sform_code = struct.unpack_from(f"{endian}2i", raw, 344)
        qb, qc, qd, qx, qy, qz = struct.unpack_from(f"{endian}6d", raw, 352)
        srow = struct.unpack_from(f"{endian}12d", raw, 400)
        xyzt_units = struct.unpack_from(f"{endian}i", raw, 500)[0]
        min_hdr = 540

    ndim = int(dim[0])
    if ndim < 3 or ndim > 7:
        raise ValidationError(
            f"External BET mask has invalid NIfTI dimensionality dim[0]={ndim}.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    for axis_idx in range(4, min(ndim, 7) + 1):
        if int(dim[axis_idx]) > 1:
            raise ValidationError(
                "External BET mask must be a 3D scalar volume, not higher-dimensional.",
                code="SPATIAL_MISMATCH",
                http_status=422,
                operation_id="algorithm.submitResult",
            )

    dims_xyz = [int(dim[1]), int(dim[2]), int(dim[3])]
    expected_dims = [int(v) for v in expected_grid["dimensionsXYZ"]]
    if dims_xyz != expected_dims:
        raise ValidationError(
            f"External BET mask dimensions {dims_xyz} do not match target grid {expected_dims}.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={"expectedDimensionsXYZ": expected_dims, "actualDimensionsXYZ": dims_xyz},
            operation_id="algorithm.submitResult",
        )

    unit_scale = _SPATIAL_UNIT_SCALE_TO_MM.get(int(xyzt_units) & 0x07)
    if unit_scale is None:
        raise ValidationError(
            "External BET mask is missing valid NIfTI spatial units (mm/m/um).",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    if qform_code <= 0 and sform_code <= 0:
        raise ValidationError(
            "External BET mask lacks both sform and qform spatial calibration.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    qform_lps = (
        _ras_to_lps(_quaternion_to_ras_affine(qb, qc, qd, qx, qy, qz, pixdim, unit_scale))
        if qform_code > 0
        else None
    )
    sform_lps = (
        _ras_to_lps([float(v) * unit_scale for v in srow] + [0.0, 0.0, 0.0, 1.0])
        if sform_code > 0
        else None
    )
    if qform_lps is not None:
        _assert_finite_invertible_affine(qform_lps, "qform")
    if sform_lps is not None:
        _assert_finite_invertible_affine(sform_lps, "sform")

    if qform_lps is not None and sform_lps is not None:
        qs_delta = _max_corner_delta_mm(qform_lps, sform_lps, expected_dims)
        if not math.isfinite(qs_delta) or qs_delta > _CORNER_TOLERANCE_MM:
            raise ValidationError(
                f"External BET mask qform and sform disagree by {qs_delta:.6f} mm.",
                code="SPATIAL_MISMATCH",
                http_status=422,
                operation_id="algorithm.submitResult",
            )

    selected_lps = sform_lps if sform_lps is not None else qform_lps
    assert selected_lps is not None
    expected_affine = [float(v) for v in expected_grid["voxelToWorld"]]
    corner_delta = _max_corner_delta_mm(selected_lps, expected_affine, expected_dims)
    if not math.isfinite(corner_delta) or corner_delta > _CORNER_TOLERANCE_MM:
        raise ValidationError(
            f"External BET mask grid diverges from target grid by {corner_delta:.6f} mm (> {_CORNER_TOLERANCE_MM} mm).",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={"maxCornerDeltaMm": corner_delta if math.isfinite(corner_delta) else None, "toleranceMm": _CORNER_TOLERANCE_MM},
            operation_id="algorithm.submitResult",
        )

    if not math.isfinite(raw_vox_offset):
        raise ValidationError(
            "External BET mask has non-finite vox_offset.",
            code="CORRUPT_ASSET",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    vox_offset = int(raw_vox_offset)

    dtype_map = {
        2: ("B", 1),   # uint8
        4: ("h", 2),   # int16
        8: ("i", 4),   # int32
        16: ("f", 4),  # float32
        64: ("d", 8),  # float64
        256: ("b", 1), # int8
        512: ("H", 2), # uint16
    }
    if datatype not in dtype_map:
        raise ValidationError(
            f"Unsupported NIfTI mask datatype code {datatype}.",
            code="UNSUPPORTED_FORMAT",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    fmt_char, bpv = dtype_map[datatype]
    nx, ny, nz = dims_xyz
    total_voxels = nx * ny * nz
    needed = total_voxels * bpv
    if vox_offset < min_hdr or vox_offset + needed > len(raw):
        raise ValidationError(
            "External BET mask vox_offset is out of bounds or voxel buffer is truncated.",
            code="CORRUPT_ASSET",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    scaling_active = math.isfinite(scl_slope) and scl_slope != 0.0
    if scaling_active and not math.isfinite(scl_inter):
        raise ValidationError(
            "External BET mask has non-finite scl_inter with active scl_slope.",
            code="INVALID_ARGUMENT",
            http_status=422,
            operation_id="algorithm.submitResult",
        )
    slope = float(scl_slope) if scaling_active else 1.0
    inter = float(scl_inter) if scaling_active else 0.0

    # NIfTI voxel data is X-fastest (offset = x + nx * (y + ny * z)), identical to Core ZYX X-fastest!
    out = bytearray(total_voxels)
    fg = 0
    if fmt_char == "B" and slope == 1.0 and inter == 0.0:
        src = raw[vox_offset : vox_offset + total_voxels]
        for idx, val in enumerate(src):
            if val != 0:
                out[idx] = 1
                fg += 1
    else:
        values = struct.unpack_from(f"{endian}{total_voxels}{fmt_char}", raw, vox_offset)
        for idx, raw_v in enumerate(values):
            fv = float(raw_v)
            if not math.isfinite(fv):
                raise ValidationError(
                    "External BET mask contains non-finite voxel values.",
                    code="INVALID_ARGUMENT",
                    http_status=422,
                    operation_id="algorithm.submitResult",
                )
            scaled = fv * slope + inter
            if scaled > 0.5:
                out[idx] = 1
                fg += 1

    return bytes(out), fg


def _extract_volume_compute_digest_and_grid(
    revision_detail: Mapping[str, Any],
) -> tuple[str | None, dict[str, Any] | None]:
    """Extract canonical raw compute binary SHA-256 and authoritative RegularGrid from volume revision detail."""
    payload = revision_detail.get("payload")
    if not isinstance(payload, Mapping):
        rev = revision_detail.get("revision")
        payload = rev.get("payload") if isinstance(rev, Mapping) else None
    if not isinstance(payload, Mapping):
        return None, None

    grid: dict[str, Any] | None = None
    if isinstance(payload.get("regularGrid"), Mapping):
        grid = dict(payload["regularGrid"])
    elif isinstance(payload.get("grid"), Mapping):
        grid = dict(payload["grid"])

    for key in ("rawBinarySha256", "ctRawBinarySha256"):
        val = payload.get(key)
        if isinstance(val, str) and len(val) == 64:
            return val.lower(), grid

    # Fallback: resolve computeAssetId from revision assetBindings / assets
    compute_asset_id = payload.get("computeAssetId")
    rev_obj = revision_detail.get("revision") if isinstance(revision_detail.get("revision"), Mapping) else revision_detail
    bindings = rev_obj.get("assetBindings") if isinstance(rev_obj, Mapping) else None
    if isinstance(bindings, list):
        for b in bindings:
            if not isinstance(b, Mapping):
                continue
            asset = b.get("asset")
            if not isinstance(asset, Mapping):
                continue
            if (
                (isinstance(compute_asset_id, str) and asset.get("assetId") == compute_asset_id)
                or b.get("role") in ("compute-array", "volume-data")
            ):
                sha = asset.get("sha256")
                if isinstance(sha, str) and len(sha) == 64:
                    return sha.lower(), grid
    assets = revision_detail.get("assets")
    if isinstance(assets, list) and assets:
        first = assets[0]
        if isinstance(first, Mapping) and isinstance(first.get("sha256"), str):
            return str(first["sha256"]).lower(), grid
    return None, grid


def run_external_fsl_bet(
    client: MedicalSpatialClient,
    *,
    project_id: str,
    volume: ArtifactRef | Mapping[str, Any] | str,
    workspace_id: str | None = None,
    bet_command: Sequence[str] = ("bet",),
    use_wsl: bool = False,
    fractional_intensity: float = 0.5,
    extra_bet_args: Sequence[str] = (),
    timeout_s: float = 300.0,
    segment_id: str = "brain",
    segment_label: str = "Brain (FSL BET)",
    result_name: str | None = None,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    """
    Execute an external user-installed FSL BET binary against a pinned Core MRI volume and
    submit the validated binary brain mask as an unapproved candidate segmentation.
    """
    if not bet_command:
        raise ValueError("bet_command must contain at least one executable token.")
    if not (0.0 < fractional_intensity < 1.0):
        raise ValueError("fractional_intensity must lie strictly inside (0, 1).")

    project = client.projects.open(project_id, workspace_id=workspace_id)
    vol_ref = ArtifactRef.parse(volume)

    # Fetch authoritative volume metadata (regularGrid + canonical compute binary SHA-256)
    rev_detail = project.artifacts.get_revision(vol_ref.id, vol_ref.revision, timeout_s=timeout_s)
    compute_digest_sha256, rev_grid = _extract_volume_compute_digest_and_grid(rev_detail)

    tmp_dir = Path(tempfile.mkdtemp(prefix="ms-fsl-bet-"))
    try:
        input_nii = tmp_dir / "input_mri.nii.gz"
        output_prefix = tmp_dir / "bet_out"

        dl = project.download_nifti(
            vol_ref,
            input_nii,
            compression="gzip",
            nifti_version="nifti-1",
            timeout_s=timeout_s,
        )
        target_grid = rev_grid or dl["regularGrid"]
        if not isinstance(target_grid, Mapping):
            raise ValidationError(
                "Could not resolve authoritative RegularGrid for pinned source volume.",
                code="CORRUPT_ASSET",
                http_status=422,
                operation_id="algorithm.submitResult",
            )
        source_volume_digest = compute_digest_sha256 or dl["sha256"]

        cmd_input = windows_path_to_wsl(input_nii) if use_wsl else str(input_nii)
        cmd_prefix = windows_path_to_wsl(output_prefix) if use_wsl else str(output_prefix)
        argv = (
            (["wsl", "--", *bet_command] if use_wsl else list(bet_command))
            + [cmd_input, cmd_prefix, "-m", "-n", "-f", f"{fractional_intensity:.4f}"]
            + list(extra_bet_args)
        )

        # Strictly shell=False (argument array only — zero shell injection).
        proc = subprocess.run(
            argv,
            shell=False,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"External FSL BET exited with non-zero status {proc.returncode}."
            )

        mask_path_gz = tmp_dir / "bet_out_mask.nii.gz"
        mask_path_nii = tmp_dir / "bet_out_mask.nii"
        if mask_path_gz.exists():
            mask_path = mask_path_gz
        elif mask_path_nii.exists():
            mask_path = mask_path_nii
        else:
            raise FileNotFoundError(
                "External FSL BET completed without producing bet_out_mask.nii(.gz)."
            )

        mask_u8_bytes, fg_voxels = _parse_nifti_mask_and_validate_grid(
            mask_path, target_grid
        )

        # Upload validated binary mask bytes into Core expiring staging storage
        session = project.uploads.create_session()
        session_id = str(session["uploadSessionId"])
        mask_sha256 = hashlib.sha256(mask_u8_bytes).hexdigest()
        staged = project.uploads.stage_file(
            session_id,
            "fsl_bet_brain_mask.bin",
            mask_u8_bytes,
            media_type="application/octet-stream",
        )
        staged_file = (
            staged.get("file") if isinstance(staged.get("file"), Mapping) else staged
        )
        upload_ref = {
            "uploadSessionId": session_id,
            "fileName": str(staged_file.get("fileName", "fsl_bet_brain_mask.bin")),
            "expectedSha256": mask_sha256,
            "expectedByteLength": len(mask_u8_bytes),
        }

        dims_xyz = [int(v) for v in target_grid["dimensionsXYZ"]]
        submit_key = idempotency_key or f"py-fsl-bet-{uuid.uuid4().hex[:14]}"
        submitted = project.algorithm.submit_result(
            upload_ref,
            result_type="derived-segmentation",
            target_grid=target_grid,
            mask_payload={
                "format": "raw-u8",
                "dtype": "uint8",
                "dimensionsXYZ": dims_xyz,
                "offsetIjk": [0, 0, 0],
                "storageOrder": "x-fastest",
                "targetSegmentId": segment_id,
                "targetSegmentLabel": segment_label,
                "targetSegmentNumber": 1,
            },
            declared_algorithm={
                "algorithmName": "fsl-bet",
                "algorithmVersion": "external-user-installed",
                "environment": "wsl2-external-cli" if use_wsl else "external-cli",
                "parameters": {
                    "fractionalIntensity": fractional_intensity,
                    "bundled": False,
                    "nonCommercial": True,
                    "licenseNotice": FSL_NON_COMMERCIAL_LICENSE_NOTICE,
                },
            },
            declared_inputs={
                "sourceVolume": vol_ref.to_dict(),
                "sourceVolumeDigestSha256": source_volume_digest,
            },
            name=result_name or f"FSL BET Brain Mask ({vol_ref.id}@{vol_ref.revision})",
            idempotency_key=submit_key,
            wait=True,
        )
        assert isinstance(submitted, dict)
        return {
            **submitted,
            "downloadedNiftiSha256": dl["sha256"],
            "sourceVolumeDigestSha256": source_volume_digest,
            "foregroundVoxels": fg_voxels,
            "licenseNotice": FSL_NON_COMMERCIAL_LICENSE_NOTICE,
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run external user-installed FSL BET against a Medical Spatial Core MRI volume.",
    )
    parser.add_argument("--url", required=True, help="Core service loopback base URL")
    parser.add_argument("--token", default=os.environ.get("MS_TOKEN"), help="Bearer token")
    parser.add_argument("--workspace", required=True, help="Workspace ID")
    parser.add_argument("--project", required=True, help="Project ID")
    parser.add_argument("--volume", required=True, help="Pinned MRI volume artifact ref (<id>@<rev>)")
    parser.add_argument("--bet-bin", default="bet", help="External FSL bet executable name")
    parser.add_argument("--wsl", action="store_true", help="Invoke bet through Windows WSL2 (`wsl -- bet`)")
    parser.add_argument("-f", "--fractional-intensity", type=float, default=0.5)
    parser.add_argument("--timeout", type=float, default=300.0)
    args = parser.parse_args(argv)

    with MedicalSpatialClient(
        args.url,
        token=args.token,
        workspace_id=args.workspace,
        project_id=args.project,
    ) as client:
        res = run_external_fsl_bet(
            client,
            project_id=args.project,
            volume=args.volume,
            bet_command=(args.bet_bin,),
            use_wsl=args.wsl,
            fractional_intensity=args.fractional_intensity,
            timeout_s=args.timeout,
        )
    seg_ref = res.get("segmentation") or res.get("publishedArtifact")
    print(
        f"Submitted unapproved FSL BET candidate: {seg_ref} "
        f"(foregroundVoxels={res['foregroundVoxels']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
