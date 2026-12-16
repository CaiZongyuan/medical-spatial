"""Deterministic synthetic-supplement NIfTI dataset generator for MS-30 (PERF-02).

Generates exact Plan §16.3 / T4 tier volumes & overlapping segmentations without
requiring external binary downloads or committing huge raw medical volumes to git:

- basic-300x5:    512 x 512 x 300 int16 CT (150 MiB) + 5 segments (all visible; liver + overlapping tumors/vessel + spleen)
- standard-600x20: 512 x 512 x 600 int16 CT (300 MiB) + 20 segments (10 visible, 10 hidden, 1 actively edited; overlapping hepatic structures)

Explicitly marks every generated manifest with:
  syntheticData: true, dataOrigin: "synthetic-supplement"
per T4 & MS-30 Acceptance Criteria.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import pathlib
import sys
import time
from typing import Any

import numpy as np

from medical_spatial_engine.nifti_io import write_nifti_file

SCHEMA_VERSION = 1
DEFAULT_SEED = 20261216


def _sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _fill_ellipsoid(
    mask: np.ndarray,
    label_val: int,
    center_zyx: tuple[float, float, float],
    radii_zyx: tuple[float, float, float],
    lobulation: float = 0.0,
) -> int:
    """Fill an ellipsoid (with optional deterministic surface lobulation) inside its tight bbox."""
    nz, ny, nx = mask.shape
    cz, cy, cx = center_zyx
    rz, ry, rx = radii_zyx
    pad = 1.0 + abs(lobulation)
    z0 = max(0, int(math.floor(cz - rz * pad)))
    z1 = min(nz, int(math.ceil(cz + rz * pad)) + 1)
    y0 = max(0, int(math.floor(cy - ry * pad)))
    y1 = min(ny, int(math.ceil(cy + ry * pad)) + 1)
    x0 = max(0, int(math.floor(cx - rx * pad)))
    x1 = min(nx, int(math.ceil(cx + rx * pad)) + 1)
    if z0 >= z1 or y0 >= y1 or x0 >= x1:
        return 0

    zz = (np.arange(z0, z1, dtype=np.float32)[:, None, None] - cz) / max(1.0, rz)
    yy = (np.arange(y0, y1, dtype=np.float32)[None, :, None] - cy) / max(1.0, ry)
    xx = (np.arange(x0, x1, dtype=np.float32)[None, None, :] - cx) / max(1.0, rx)
    r2 = zz * zz + yy * yy + xx * xx
    if lobulation > 0.0:
        # Smooth deterministic organic undulation so VTK Flying Edges produces realistic surface detail
        wave = lobulation * (
            np.sin(xx * 5.0 + yy * 3.0) * np.cos(zz * 4.0)
            + 0.5 * np.cos(yy * 6.0 - zz * 5.0)
        )
        inside = r2 <= (1.0 + wave)
    else:
        inside = r2 <= 1.0

    sub = mask[z0:z1, y0:y1, x0:x1]
    sub[inside] = label_val
    return int(np.count_nonzero(inside))


def _fill_tube(
    mask: np.ndarray,
    label_val: int,
    z_range: tuple[int, int],
    y_base: float,
    x_base: float,
    y_amp: float,
    x_amp: float,
    radius_px: float,
) -> int:
    """Fill a gently curving tubular vessel across slices z_range."""
    nz, ny, nx = mask.shape
    z0 = max(0, z_range[0])
    z1 = min(nz, z_range[1])
    if z0 >= z1:
        return 0
    r2_lim = radius_px * radius_px
    r_ceil = int(math.ceil(radius_px)) + 1
    count = 0
    span = max(1.0, float(z1 - z0))
    for z in range(z0, z1):
        t = (z - z0) / span
        cy = y_base + y_amp * math.sin(t * math.pi * 2.0)
        cx = x_base + x_amp * math.cos(t * math.pi * 1.5)
        y0 = max(0, int(math.floor(cy)) - r_ceil)
        y1 = min(ny, int(math.ceil(cy)) + r_ceil + 1)
        x0 = max(0, int(math.floor(cx)) - r_ceil)
        x1 = min(nx, int(math.ceil(cx)) + r_ceil + 1)
        yy = np.arange(y0, y1, dtype=np.float32)[:, None] - cy
        xx = np.arange(x0, x1, dtype=np.float32)[None, :] - cx
        inside = (yy * yy + xx * xx) <= r2_lim
        sub = mask[z, y0:y1, x0:x1]
        sub[inside] = label_val
        count += int(np.count_nonzero(inside))
    return count


def _build_ct_volume(
    nz: int,
    ny: int,
    nx: int,
    primary_labels: np.ndarray,
    overlap_labels: np.ndarray,
    seed: int,
) -> np.ndarray:
    """Build realistic int16 CT HU phantom with body contour, spine, organs, vessels, and lesions."""
    ct = np.full((nz, ny, nx), -1000, dtype=np.int16)

    # Body contour oval (fast 2D mask broadcast across Z)
    yy = (np.arange(ny, dtype=np.float32)[:, None] - ny * 0.5) / (ny * 0.36)
    xx = (np.arange(nx, dtype=np.float32)[None, :] - nx * 0.5) / (nx * 0.42)
    body_2d = (yy * yy + xx * xx) <= 1.0

    # Spine cylinder (posterior center)
    sy = (np.arange(ny, dtype=np.float32)[:, None] - ny * 0.68) / 26.0
    sx = (np.arange(nx, dtype=np.float32)[None, :] - nx * 0.50) / 30.0
    spine_2d = (sy * sy + sx * sx) <= 1.0

    # Deterministic slice-varying structured tissue background (avoid random allocation overhead)
    rng = np.random.default_rng(seed)
    noise_slice = rng.integers(-12, 13, size=(ny, nx), dtype=np.int16)
    for z in range(nz):
        sl = ct[z]
        shift = (z * 7) % 16 - 8
        sl[body_2d] = np.int16(-60 + shift) + noise_slice[body_2d]
        sl[spine_2d] = np.int16(680 + (z % 25))

    # Paint organ & lesion HU intensities matching segmentation masks
    ct[primary_labels == 1] = 65  # Liver parenchyma
    ct[primary_labels >= 2] = 55  # Other soft-tissue organs / structures
    ct[overlap_labels == 1] = 32  # Tumor_1 hypodense lesion
    ct[overlap_labels == 2] = 38  # Tumor_2 lesion
    ct[overlap_labels == 3] = 175  # Portal vein contrast-enhanced
    ct[overlap_labels >= 4] = 155  # Additional vascular / overlapping lesions
    return ct


def _make_ras_affine(spacing_xyz: tuple[float, float, float], origin_lps: tuple[float, float, float]) -> np.ndarray:
    sx, sy, sz = spacing_xyz
    ox, oy, oz = origin_lps
    # M_lps = diag(sx, sy, sz) + [ox, oy, oz]; M_ras = diag(-1, -1, 1, 1) @ M_lps
    return np.array(
        [
            [-sx, 0.0, 0.0, -ox],
            [0.0, -sy, 0.0, -oy],
            [0.0, 0.0, sz, oz],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )


def generate_tier(out_dir: pathlib.Path, tier: str, seed: int = DEFAULT_SEED) -> dict[str, Any]:
    t0 = time.perf_counter()
    tier_dir = out_dir / tier
    tier_dir.mkdir(parents=True, exist_ok=True)

    nx, ny = 512, 512
    if tier == "basic-300x5":
        nz = 300
        spacing_xyz = (0.75, 0.75, 1.5)
        origin_lps = (-192.0, -192.0, -225.0)
        central_z = 150
        visible_count = 5
    elif tier == "standard-600x20":
        nz = 600
        spacing_xyz = (0.75, 0.75, 1.0)
        origin_lps = (-192.0, -192.0, -300.0)
        central_z = 300
        visible_count = 10
    else:
        raise ValueError(f"Unsupported tier: {tier}")

    primary = np.zeros((nz, ny, nx), dtype=np.uint8)
    overlap = np.zeros((nz, ny, nx), dtype=np.uint8)

    segments_spec: list[dict[str, Any]] = []

    # 1. Primary Liver (label 1 in primary_labels) - substantial realistic organ for VTK Flying Edges
    liver_rz = 64.0 if nz == 300 else 96.0
    _fill_ellipsoid(
        primary,
        1,
        center_zyx=(float(central_z), 232.0, 188.0),
        radii_zyx=(liver_rz, 84.0, 92.0),
        lobulation=0.12,
    )
    segments_spec.append(
        {
            "segmentId": "seg-01-liver",
            "segmentNumber": 1,
            "label": "Liver",
            "fileName": "labels_primary.nii.gz",
            "labelValue": 1,
            "defaultVisible": True,
            "role": "reconstruct-target",
        }
    )

    # 2. Overlapping Tumor_1 (label 1 in overlap_labels) - ACTIVE EDIT TARGET centered near (232, 232, central_z)
    # Placed inside liver so 64x64 stroke region [200..263, 200..263] at central_z edits real overlapping anatomy
    _fill_ellipsoid(
        overlap,
        1,
        center_zyx=(float(central_z), 232.0, 224.0),
        radii_zyx=(18.0 if nz == 300 else 26.0, 22.0, 22.0),
        lobulation=0.06,
    )
    segments_spec.append(
        {
            "segmentId": "seg-02-tumor-1",
            "segmentNumber": 2,
            "label": "Tumor_1",
            "fileName": "labels_overlap.nii.gz",
            "labelValue": 1,
            "defaultVisible": True,
            "role": "active-edit-target",
        }
    )

    # 3. Overlapping Tumor_2 (label 2 in overlap_labels)
    _fill_ellipsoid(
        overlap,
        2,
        center_zyx=(float(central_z - (20 if nz == 300 else 36)), 215.0, 158.0),
        radii_zyx=(14.0 if nz == 300 else 20.0, 18.0, 18.0),
    )
    segments_spec.append(
        {
            "segmentId": "seg-03-tumor-2",
            "segmentNumber": 3,
            "label": "Tumor_2",
            "fileName": "labels_overlap.nii.gz",
            "labelValue": 2,
            "defaultVisible": True,
            "role": "overlapping-lesion",
        }
    )

    # 4. Overlapping Portal Vein (label 3 in overlap_labels)
    _fill_tube(
        overlap,
        3,
        z_range=(central_z - (50 if nz == 300 else 80), central_z + (50 if nz == 300 else 80)),
        y_base=240.0,
        x_base=192.0,
        y_amp=18.0,
        x_amp=14.0,
        radius_px=8.5,
    )
    segments_spec.append(
        {
            "segmentId": "seg-04-portal-vein",
            "segmentNumber": 4,
            "label": "Portal_Vein",
            "fileName": "labels_overlap.nii.gz",
            "labelValue": 3,
            "defaultVisible": True,
            "role": "overlapping-vessel",
        }
    )

    # 5. Spleen (label 2 in primary_labels)
    _fill_ellipsoid(
        primary,
        2,
        center_zyx=(float(central_z + (10 if nz == 300 else 20)), 256.0, 348.0),
        radii_zyx=(38.0 if nz == 300 else 58.0, 44.0, 40.0),
        lobulation=0.08,
    )
    segments_spec.append(
        {
            "segmentId": "seg-05-spleen",
            "segmentNumber": 5,
            "label": "Spleen",
            "fileName": "labels_primary.nii.gz",
            "labelValue": 2,
            "defaultVisible": True,
            "role": "organ",
        }
    )

    if tier == "standard-600x20":
        # Add 15 additional realistic anatomical structures (total 20 segments: 10 visible, 10 hidden)
        extra_primary = [
            ("seg-06-kidney-right", 6, "Kidney_Right", 3, (235.0, 296.0, 178.0), (42.0, 30.0, 26.0), True),
            ("seg-07-kidney-left", 7, "Kidney_Left", 4, (245.0, 298.0, 336.0), (42.0, 30.0, 26.0), True),
            ("seg-08-stomach", 8, "Stomach", 5, (320.0, 200.0, 302.0), (45.0, 36.0, 38.0), True),
            ("seg-09-pancreas", 9, "Pancreas", 6, (275.0, 252.0, 268.0), (22.0, 18.0, 44.0), True),
            ("seg-10-aorta", 10, "Aorta", 7, None, None, True),
            ("seg-11-ivc", 11, "IVC", 8, None, None, False),
            ("seg-12-gallbladder", 12, "Gallbladder", 9, (252.0, 192.0, 212.0), (22.0, 16.0, 16.0), False),
            ("seg-13-adrenal-right", 13, "Adrenal_Right", 10, (296.0, 286.0, 194.0), (14.0, 12.0, 12.0), False),
            ("seg-14-adrenal-left", 14, "Adrenal_Left", 11, (302.0, 290.0, 316.0), (14.0, 12.0, 12.0), False),
            ("seg-15-duodenum", 15, "Duodenum", 12, (262.0, 224.0, 240.0), (24.0, 18.0, 18.0), False),
            ("seg-16-colon-asc", 16, "Colon_Asc", 13, (175.0, 250.0, 152.0), (50.0, 22.0, 22.0), False),
            ("seg-17-colon-desc", 17, "Colon_Desc", 14, (175.0, 262.0, 364.0), (50.0, 22.0, 22.0), False),
            ("seg-18-lung-lower-r", 18, "Lung_Lower_R", 15, (470.0, 252.0, 186.0), (65.0, 56.0, 50.0), False),
            ("seg-19-lung-lower-l", 19, "Lung_Lower_L", 16, (470.0, 258.0, 330.0), (65.0, 56.0, 50.0), False),
        ]
        for seg_id, seg_num, label, lval, center, radii, vis in extra_primary:
            if seg_id == "seg-10-aorta":
                _fill_tube(primary, lval, (80, 520), 296.0, 264.0, 4.0, 5.0, 10.0)
            elif seg_id == "seg-11-ivc":
                _fill_tube(primary, lval, (90, 510), 282.0, 232.0, 5.0, 4.0, 11.0)
            else:
                assert center is not None and radii is not None
                _fill_ellipsoid(primary, lval, center, radii, lobulation=0.05)
            segments_spec.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": label,
                    "fileName": "labels_primary.nii.gz",
                    "labelValue": lval,
                    "defaultVisible": vis,
                    "role": "organ" if vis else "hidden-structure",
                }
            )

        # 20th segment: Hepatic Vein (label 4 in overlap_labels, hidden by default so visible == 10 exactly)
        _fill_tube(overlap, 4, (240, 370), 220.0, 176.0, 14.0, 16.0, 7.0)
        segments_spec.append(
            {
                "segmentId": "seg-20-hepatic-vein",
                "segmentNumber": 20,
                "label": "Hepatic_Vein",
                "fileName": "labels_overlap.nii.gz",
                "labelValue": 4,
                "defaultVisible": False,
                "role": "overlapping-vessel-hidden",
            }
        )

    # Compute genuine overlap statistics before writing
    primary_fg = primary > 0
    overlap_fg = overlap > 0
    overlap_voxels = int(np.count_nonzero(primary_fg & overlap_fg))
    union_voxels = int(np.count_nonzero(primary_fg | overlap_fg))
    overlap_ratio = round(overlap_voxels / max(1, union_voxels), 6)

    ct = _build_ct_volume(nz, ny, nx, primary, overlap, seed=seed + nz)
    affine_ras = _make_ras_affine(spacing_xyz, origin_lps)

    ct_path = tier_dir / "ct.nii"
    primary_path = tier_dir / "labels_primary.nii.gz"
    overlap_path = tier_dir / "labels_overlap.nii.gz"

    write_nifti_file(
        ct_path,
        ct,
        affine_ras,
        nifti_version=1,
        qform_code=1,
        sform_code=1,
        spatial_unit_code=2,
        scl_slope=1.0,
        scl_inter=0.0,
        compress=False,
    )
    write_nifti_file(
        primary_path,
        primary,
        affine_ras,
        nifti_version=1,
        qform_code=1,
        sform_code=1,
        spatial_unit_code=2,
        scl_slope=1.0,
        scl_inter=0.0,
        compress=True,
    )
    write_nifti_file(
        overlap_path,
        overlap,
        affine_ras,
        nifti_version=1,
        qform_code=1,
        sform_code=1,
        spatial_unit_code=2,
        scl_slope=1.0,
        scl_inter=0.0,
        compress=True,
    )

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "tier": tier,
        "syntheticData": True,
        "dataOrigin": "synthetic-supplement",
        "seed": seed,
        "dimensionsXYZ": [nx, ny, nz],
        "dtype": "int16",
        "spacingMm": list(spacing_xyz),
        "originLPS": list(origin_lps),
        "rawVolumeByteLength": int(ct.nbytes),
        "centralSliceZ": central_z,
        "editRoi64x64": {"originX": 200, "originY": 200, "width": 64, "height": 64, "sliceZ": central_z},
        "segmentCount": len(segments_spec),
        "visibleSegmentCount": visible_count,
        "activeEditSegmentId": "seg-02-tumor-1",
        "reconstructSegmentId": "seg-01-liver",
        "overlapVoxelCount": overlap_voxels,
        "unionForegroundVoxelCount": union_voxels,
        "overlapRatio": overlap_ratio,
        "files": {
            "ct": {
                "fileName": ct_path.name,
                "byteLength": ct_path.stat().st_size,
                "sha256": _sha256_file(ct_path),
            },
            "labelsPrimary": {
                "fileName": primary_path.name,
                "byteLength": primary_path.stat().st_size,
                "sha256": _sha256_file(primary_path),
            },
            "labelsOverlap": {
                "fileName": overlap_path.name,
                "byteLength": overlap_path.stat().st_size,
                "sha256": _sha256_file(overlap_path),
            },
        },
        "segments": segments_spec,
        "generationDurationMs": elapsed_ms,
    }
    (tier_dir / "dataset-manifest.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
    )
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=pathlib.Path, required=True)
    parser.add_argument(
        "--tiers",
        nargs="+",
        default=["basic-300x5", "standard-600x20"],
        choices=["basic-300x5", "standard-600x20"],
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    results = {}
    for tier in args.tiers:
        manifest_path = args.out_dir / tier / "dataset-manifest.json"
        ct_path = args.out_dir / tier / "ct.nii"
        if manifest_path.exists() and ct_path.exists():
            cached = json.loads(manifest_path.read_text(encoding="utf-8"))
            if cached.get("seed") == args.seed and cached.get("tier") == tier:
                results[tier] = cached
                continue
        results[tier] = generate_tier(args.out_dir, tier, seed=args.seed)

    sys.stdout.write(json.dumps({"schemaVersion": SCHEMA_VERSION, "tiers": results}, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
