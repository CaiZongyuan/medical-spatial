#!/usr/bin/env python3
"""
Standalone license-isolated external FSL BET bridge built on the public Medical Spatial Python SDK.

License boundary:
  FSL (FMRIB Software Library) is non-commercial academic software and is NEVER bundled into
  Medical Spatial Core or its Python spatial worker. This example runs a user-installed external
  `bet` binary (native Linux/macOS or Windows WSL2 `wsl bet`) outside Core and submits the
  resulting binary brain mask back via `algorithm.submitResult` as an UNAPPROVED candidate
  (`approvedHead: null`) ready for human clinical review.

Flow:
  1. Download pinned MRI volume via streaming SHA-256-verified `project.download_nifti(...)`.
  2. Invoke external `bet` with `subprocess.run(..., shell=False)` in an isolated temp dir.
  3. Parse & strictly validate the output NIfTI brain mask header against the exact input
     `RegularGrid` (dimensions & LPS voxel-to-world affine <= 1e-4 mm — NEVER silently resample!).
  4. Submit the validated binary mask via `project.algorithm.submit_result(...)` with
     non-commercial FSL provenance and ZERO local filesystem paths leaked.
  5. Always clean up the temporary working directory in `finally`.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import math
import os
import re
import shutil
import struct
import subprocess
import sys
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

_AFFINE_TOLERANCE_MM = 1e-4


def windows_path_to_wsl(win_path: str | os.PathLike[str]) -> str:
    """Convert a Windows drive path (<drive>:/dir/file) to /mnt/<drive>/dir/file for WSL2 `wsl bet`."""
    raw = str(win_path).replace("\\", "/")
    match = re.match(r"^([A-Za-z]):/(.*)$", raw)
    if match:
        drive = match.group(1).lower()
        rest = match.group(2)
        return f"/mnt/{drive}/{rest}"
    return raw


def _read_nifti_bytes(path: Path) -> bytes:
    raw = path.read_bytes()
    if len(raw) >= 2 and raw[0] == 0x1F and raw[1] == 0x8B:
        return gzip.decompress(raw)
    return raw


def _quaternion_to_ras_affine(
    quatern_b: float,
    quatern_c: float,
    quatern_d: float,
    qoffset_x: float,
    qoffset_y: float,
    qoffset_z: float,
    pixdim: Sequence[float],
) -> list[float]:
    qfac = -1.0 if pixdim[0] < 0 else 1.0
    b, c, d = quatern_b, quatern_c, quatern_d
    a_sq = 1.0 - (b * b + c * c + d * d)
    a = math.sqrt(a_sq) if a_sq > 0.0 else 0.0
    r00 = a * a + b * b - c * c - d * d
    r01 = 2.0 * (b * c - a * d)
    r02 = 2.0 * (b * d + a * c)
    r10 = 2.0 * (b * c + a * d)
    r11 = a * a + c * c - b * b - d * d
    r12 = 2.0 * (c * d - a * b)
    r20 = 2.0 * (b * d - a * c)
    r21 = 2.0 * (c * d + a * b)
    r22 = a * a + d * d - b * b - c * c
    sx, sy, sz = abs(pixdim[1]), abs(pixdim[2]), abs(pixdim[3]) * qfac
    return [
        r00 * sx, r01 * sy, r02 * sz, qoffset_x,
        r10 * sx, r11 * sy, r12 * sz, qoffset_y,
        r20 * sx, r21 * sy, r22 * sz, qoffset_z,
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
    raw = _read_nifti_bytes(mask_path)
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
        dim = struct.unpack_from(f"{endian}8h", raw, 40)
        datatype = struct.unpack_from(f"{endian}h", raw, 70)[0]
        pixdim = struct.unpack_from(f"{endian}8f", raw, 76)
        vox_offset = int(struct.unpack_from(f"{endian}f", raw, 108)[0])
        scl_slope, scl_inter = struct.unpack_from(f"{endian}2f", raw, 112)
        qform_code, sform_code = struct.unpack_from(f"{endian}2h", raw, 252)
        qb, qc, qd, qx, qy, qz = struct.unpack_from(f"{endian}6f", raw, 256)
        srow = struct.unpack_from(f"{endian}12f", raw, 280)
        dims_xyz = [int(dim[1]), int(dim[2]), int(dim[3])]
        if dim[0] >= 4 and dim[4] > 1:
            raise ValidationError(
                "External BET mask must be a 3D volume, not 4D.",
                code="SPATIAL_MISMATCH",
                http_status=422,
                operation_id="algorithm.submitResult",
            )
    else:
        if len(raw) < 540:
            raise ValidationError(
                "Truncated NIfTI-2 mask header.",
                code="UNSUPPORTED_FORMAT",
                http_status=422,
                operation_id="algorithm.submitResult",
            )
        datatype = struct.unpack_from(f"{endian}h", raw, 12)[0]
        dim = struct.unpack_from(f"{endian}8q", raw, 16)
        pixdim = struct.unpack_from(f"{endian}8d", raw, 104)
        vox_offset = int(struct.unpack_from(f"{endian}q", raw, 168)[0])
        scl_slope, scl_inter = struct.unpack_from(f"{endian}2d", raw, 176)
        qform_code, sform_code = struct.unpack_from(f"{endian}2i", raw, 344)
        qb, qc, qd, qx, qy, qz = struct.unpack_from(f"{endian}6d", raw, 352)
        srow = struct.unpack_from(f"{endian}12d", raw, 400)
        dims_xyz = [int(dim[1]), int(dim[2]), int(dim[3])]
        if dim[0] >= 4 and dim[4] > 1:
            raise ValidationError(
                "External BET mask must be a 3D volume, not 4D.",
                code="SPATIAL_MISMATCH",
                http_status=422,
                operation_id="algorithm.submitResult",
            )

    expected_dims = [int(v) for v in expected_grid["dimensionsXYZ"]]
    if dims_xyz != expected_dims:
        raise ValidationError(
            f"External BET mask dimensions {dims_xyz} do not match target grid {expected_dims}.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={"expectedDimensionsXYZ": expected_dims, "actualDimensionsXYZ": dims_xyz},
            operation_id="algorithm.submitResult",
        )

    if sform_code > 0:
        ras_affine = list(srow) + [0.0, 0.0, 0.0, 1.0]
    elif qform_code > 0:
        ras_affine = _quaternion_to_ras_affine(qb, qc, qd, qx, qy, qz, pixdim)
    else:
        raise ValidationError(
            "External BET mask lacks both sform and qform spatial calibration.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    # Convert NIfTI RAS+ affine to canonical Medical Spatial LPS affine: diag(-1, -1, 1, 1) @ M_ras
    lps_affine = [
        -ras_affine[0], -ras_affine[1], -ras_affine[2], -ras_affine[3],
        -ras_affine[4], -ras_affine[5], -ras_affine[6], -ras_affine[7],
        ras_affine[8], ras_affine[9], ras_affine[10], ras_affine[11],
        0.0, 0.0, 0.0, 1.0,
    ]
    expected_affine = [float(v) for v in expected_grid["voxelToWorld"]]
    max_diff = max(abs(a - b) for a, b in zip(lps_affine, expected_affine))
    if not math.isfinite(max_diff) or max_diff > _AFFINE_TOLERANCE_MM:
        raise ValidationError(
            f"External BET mask affine diverges from target grid by {max_diff:.6f} mm (> {_AFFINE_TOLERANCE_MM} mm).",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={"maxAffineDiffMm": max_diff, "toleranceMm": _AFFINE_TOLERANCE_MM},
            operation_id="algorithm.submitResult",
        )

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
    data_start = max(vox_offset, 352 if nifti_ver == 1 else 540)
    needed = total_voxels * bpv
    if len(raw) < data_start + needed:
        raise ValidationError(
            "Truncated NIfTI voxel buffer in external BET mask.",
            code="CORRUPT_ASSET",
            http_status=422,
            operation_id="algorithm.submitResult",
        )

    slope = 1.0 if (not math.isfinite(scl_slope) or scl_slope == 0.0) else float(scl_slope)
    inter = 0.0 if not math.isfinite(scl_inter) else float(scl_inter)

    # NIfTI voxel data is X-fastest (offset = x + nx * (y + ny * z)), identical to Core ZYX X-fastest!
    out = bytearray(total_voxels)
    fg = 0
    if fmt_char == "B" and slope == 1.0 and inter == 0.0:
        src = raw[data_start : data_start + total_voxels]
        for idx, val in enumerate(src):
            if val != 0:
                out[idx] = 1
                fg += 1
    else:
        values = struct.unpack_from(f"{endian}{total_voxels}{fmt_char}", raw, data_start)
        for idx, raw_v in enumerate(values):
            scaled = float(raw_v) * slope + inter
            if math.isfinite(scaled) and scaled > 0.5:
                out[idx] = 1
                fg += 1

    return bytes(out), fg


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
        target_grid = dl["regularGrid"]

        cmd_input = windows_path_to_wsl(input_nii) if use_wsl else str(input_nii)
        cmd_prefix = windows_path_to_wsl(output_prefix) if use_wsl else str(output_prefix)
        argv = (
            (["wsl", *bet_command] if use_wsl else list(bet_command))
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
            result_type="derived-segmentation-set",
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
                "params": {
                    "fractionalIntensity": fractional_intensity,
                    "bundled": False,
                    "nonCommercial": True,
                    "licenseNotice": FSL_NON_COMMERCIAL_LICENSE_NOTICE,
                },
            },
            declared_inputs={
                "sourceVolume": vol_ref.to_dict(),
                "sourceVolumeDigestSha256": dl["sha256"],
            },
            name=result_name or f"FSL BET Brain Mask ({vol_ref.id}@{vol_ref.revision})",
            idempotency_key=submit_key,
            wait=True,
        )
        assert isinstance(submitted, dict)
        return {
            **submitted,
            "downloadedNiftiSha256": dl["sha256"],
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
    parser.add_argument("--wsl", action="store_true", help="Invoke bet through Windows WSL2 (`wsl bet`)")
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
