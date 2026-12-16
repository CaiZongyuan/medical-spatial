"""Deterministic 3-tier synthetic-supplement NIfTI dataset generator for MS-60 (PERF-03).

Preserves exact MS-30 (PERF-02) Basic (300x5) & Standard (600x20) tiers bit-for-bit,
and adds the Plan §16.3 Stress tier:
- basic-300x5:      512 x 512 x 300 int16 CT (150 MiB) +   5 segments (5 visible)
- standard-600x20:  512 x 512 x 600 int16 CT (300 MiB) +  20 segments (10 visible, 10 hidden, 1 edited)
- stress-1000x104:  512 x 512 x 1000 int16 CT (500 MiB) + 104 segments (100+ objects: 10 default visible,
                    4 display rotation groups, show-all-104 mode, 1 actively edited overlapping lesion)

Explicitly marks every generated manifest with:
  syntheticData: true, dataOrigin: "synthetic-supplement"
per Plan §16.3 / T4 & MS-60 Acceptance Criteria.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import sys
import time
from typing import Any

import numpy as np

from medical_spatial_engine.nifti_io import write_nifti_file

# Import MS-30 generator helpers so basic-300x5 and standard-600x20 stay 100% bit-identical to PERF-02
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import ms30_dataset_gen as ms30  # noqa: E402

SCHEMA_VERSION = 1
DEFAULT_SEED = ms30.DEFAULT_SEED


def _sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def generate_stress_1000x104(out_dir: pathlib.Path, seed: int = DEFAULT_SEED) -> dict[str, Any]:
    """Generate 512x512x1000 int16 CT (500 MiB) + 104 independent overlapping segments."""
    t0 = time.perf_counter()
    tier = "stress-1000x104"
    tier_dir = out_dir / tier
    tier_dir.mkdir(parents=True, exist_ok=True)

    nx, ny, nz = 512, 512, 1000
    spacing_xyz = (0.75, 0.75, 0.75)
    origin_lps = (-192.0, -192.0, -375.0)
    central_z = 500
    default_visible_count = 10

    primary = np.zeros((nz, ny, nx), dtype=np.uint8)
    overlap = np.zeros((nz, ny, nx), dtype=np.uint8)
    segments_spec: list[dict[str, Any]] = []

    # 1..5: Core liver + overlapping lesions + portal vein + spleen (centered at z=500)
    ms30._fill_ellipsoid(
        primary,
        1,
        center_zyx=(float(central_z), 232.0, 188.0),
        radii_zyx=(120.0, 84.0, 92.0),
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
            "group": "group-a",
            "role": "reconstruct-target",
        }
    )

    # 2: Active edit target strictly inside [200..263, 200..263] at z=500
    ms30._fill_ellipsoid(
        overlap,
        1,
        center_zyx=(float(central_z), 232.0, 224.0),
        radii_zyx=(32.0, 22.0, 22.0),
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
            "group": "group-a",
            "role": "active-edit-target",
        }
    )

    # 3: Overlapping Tumor_2
    ms30._fill_ellipsoid(
        overlap,
        2,
        center_zyx=(float(central_z - 55), 215.0, 158.0),
        radii_zyx=(26.0, 18.0, 18.0),
    )
    segments_spec.append(
        {
            "segmentId": "seg-03-tumor-2",
            "segmentNumber": 3,
            "label": "Tumor_2",
            "fileName": "labels_overlap.nii.gz",
            "labelValue": 2,
            "defaultVisible": True,
            "group": "group-a",
            "role": "overlapping-lesion",
        }
    )

    # 4: Overlapping Portal Vein
    ms30._fill_tube(
        overlap,
        3,
        z_range=(central_z - 120, central_z + 120),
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
            "group": "group-a",
            "role": "overlapping-vessel",
        }
    )

    # 5: Spleen
    ms30._fill_ellipsoid(
        primary,
        2,
        center_zyx=(float(central_z + 30), 256.0, 348.0),
        radii_zyx=(78.0, 44.0, 40.0),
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
            "group": "group-a",
            "role": "organ",
        }
    )

    # 6..20: Core thoracic/abdominal structures spanning the 1000-slice Z axis
    core_extra = [
        ("seg-06-kidney-right", 6, "Kidney_Right", 3, (390.0, 296.0, 178.0), (54.0, 30.0, 26.0), True),
        ("seg-07-kidney-left", 7, "Kidney_Left", 4, (405.0, 298.0, 336.0), (54.0, 30.0, 26.0), True),
        ("seg-08-stomach", 8, "Stomach", 5, (535.0, 200.0, 302.0), (62.0, 36.0, 38.0), True),
        ("seg-09-pancreas", 9, "Pancreas", 6, (455.0, 252.0, 268.0), (28.0, 18.0, 44.0), True),
        ("seg-10-aorta", 10, "Aorta", 7, None, None, True),
        ("seg-11-ivc", 11, "IVC", 8, None, None, False),
        ("seg-12-gallbladder", 12, "Gallbladder", 9, (420.0, 192.0, 212.0), (28.0, 16.0, 16.0), False),
        ("seg-13-adrenal-right", 13, "Adrenal_Right", 10, (485.0, 286.0, 194.0), (18.0, 12.0, 12.0), False),
        ("seg-14-adrenal-left", 14, "Adrenal_Left", 11, (495.0, 290.0, 316.0), (18.0, 12.0, 12.0), False),
        ("seg-15-duodenum", 15, "Duodenum", 12, (435.0, 224.0, 240.0), (30.0, 18.0, 18.0), False),
        ("seg-16-colon-asc", 16, "Colon_Asc", 13, (280.0, 250.0, 152.0), (75.0, 22.0, 22.0), False),
        ("seg-17-colon-desc", 17, "Colon_Desc", 14, (280.0, 262.0, 364.0), (75.0, 22.0, 22.0), False),
        ("seg-18-lung-lower-r", 18, "Lung_Lower_R", 15, (760.0, 252.0, 186.0), (110.0, 56.0, 50.0), False),
        ("seg-19-lung-lower-l", 19, "Lung_Lower_L", 16, (760.0, 258.0, 330.0), (110.0, 56.0, 50.0), False),
    ]
    for seg_id, seg_num, label, lval, center, radii, vis in core_extra:
        if seg_id == "seg-10-aorta":
            ms30._fill_tube(primary, lval, (60, 940), 296.0, 264.0, 4.0, 5.0, 10.0)
        elif seg_id == "seg-11-ivc":
            ms30._fill_tube(primary, lval, (80, 920), 282.0, 232.0, 5.0, 4.0, 11.0)
        else:
            assert center is not None and radii is not None
            ms30._fill_ellipsoid(primary, lval, center, radii, lobulation=0.05)
        segments_spec.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": label,
                "fileName": "labels_primary.nii.gz",
                "labelValue": lval,
                "defaultVisible": vis,
                "group": "group-a" if vis else "group-b",
                "role": "organ" if vis else "secondary-organ",
            }
        )

    # 20: Overlapping Hepatic Vein
    ms30._fill_tube(overlap, 4, (400, 620), 220.0, 176.0, 14.0, 16.0, 7.0)
    segments_spec.append(
        {
            "segmentId": "seg-20-hepatic-vein",
            "segmentNumber": 20,
            "label": "Hepatic_Vein",
            "fileName": "labels_overlap.nii.gz",
            "labelValue": 4,
            "defaultVisible": False,
            "group": "group-b",
            "role": "overlapping-vessel-hidden",
        }
    )

    # 21..100: 80 distinct non-overlapping anatomical sub-structures (ribs, vertebrae, lymph nodes,
    # vascular branches, pelvic/thoracic nodules) tiled cleanly across z = 20..980 in primary labels 17..96.
    # Placed in clean 3D grid slots inside body contour so every single segment is guaranteed non-empty.
    for idx in range(80):
        seg_num = 21 + idx
        lval = 17 + idx
        # 20 Z bands (from z=24 to z=974, step 50) x 4 angular/spatial quadrants per band
        z_band = idx // 4
        quad = idx % 4
        cz = 24.0 + z_band * 50.0
        # Keep well away from central liver/edit ROI (y=200..264, x=200..264 at z~500) and cleanly separated
        quad_centers = [
            (132.0, 128.0),  # anterior-right
            (132.0, 384.0),  # anterior-left
            (366.0, 134.0),  # posterior-right
            (366.0, 378.0),  # posterior-left
        ]
        cy, cx = quad_centers[quad]
        rz = 10.0 + float(idx % 4) * 1.5
        ry = 11.0 + float((idx // 2) % 3) * 1.5
        rx = 11.0 + float((idx // 3) % 3) * 1.5
        ms30._fill_ellipsoid(
            primary,
            lval,
            center_zyx=(cz, cy, cx),
            radii_zyx=(rz, ry, rx),
            lobulation=0.04,
        )
        if seg_num <= 26:
            grp = "group-b"
        elif seg_num <= 42:
            grp = "group-c"
        elif seg_num <= 62:
            grp = "group-d"
        else:
            grp = "group-e"
        segments_spec.append(
            {
                "segmentId": f"seg-{seg_num:03d}-struct-{idx + 1:02d}",
                "segmentNumber": seg_num,
                "label": f"Structure_{seg_num:03d}",
                "fileName": "labels_primary.nii.gz",
                "labelValue": lval,
                "defaultVisible": False,
                "group": grp,
                "role": "stress-substructure",
            }
        )

    # 101..104: 4 additional overlapping intrahepatic / intrasplenic sub-lesions in labels_overlap (values 5..8)
    extra_overlaps = [
        ("seg-101-liver-lesion-a", 101, "Liver_Lesion_A", 5, (470.0, 224.0, 172.0), (14.0, 12.0, 12.0)),
        ("seg-102-liver-lesion-b", 102, "Liver_Lesion_B", 6, (535.0, 248.0, 184.0), (14.0, 12.0, 12.0)),
        ("seg-103-spleen-nodule", 103, "Spleen_Nodule", 7, (530.0, 256.0, 348.0), (12.0, 10.0, 10.0)),
        ("seg-104-lung-nodule-r", 104, "Lung_Nodule_R", 8, (760.0, 252.0, 186.0), (14.0, 12.0, 12.0)),
    ]
    for seg_id, seg_num, label, lval, center, radii in extra_overlaps:
        ms30._fill_ellipsoid(overlap, lval, center_zyx=center, radii_zyx=radii, lobulation=0.05)
        segments_spec.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": label,
                "fileName": "labels_overlap.nii.gz",
                "labelValue": lval,
                "defaultVisible": False,
                "group": "group-e",
                "role": "stress-overlapping-lesion",
            }
        )

    assert len(segments_spec) == 104, f"Expected 104 segments, got {len(segments_spec)}"

    primary_fg = primary > 0
    overlap_fg = overlap > 0
    overlap_voxels = int(np.count_nonzero(primary_fg & overlap_fg))
    union_voxels = int(np.count_nonzero(primary_fg | overlap_fg))
    overlap_ratio = round(overlap_voxels / max(1, union_voxels), 6)

    ct = ms30._build_ct_volume(nz, ny, nx, primary, overlap, seed=seed + nz)
    affine_ras = ms30._make_ras_affine(spacing_xyz, origin_lps)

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
        "editRoi64x64": {
            "originX": 200,
            "originY": 200,
            "width": 64,
            "height": 64,
            "sliceZ": central_z,
        },
        "segmentCount": len(segments_spec),
        "visibleSegmentCount": default_visible_count,
        "activeEditSegmentId": "seg-02-tumor-1",
        "reconstructSegmentId": "seg-01-liver",
        "batchReconstructSegmentIds": [
            "seg-01-liver",
            "seg-05-spleen",
            "seg-06-kidney-right",
            "seg-07-kidney-left",
        ],
        "crossSliceJumpSequence": [0, 500, 999, 250],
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
        default=["basic-300x5", "standard-600x20", "stress-1000x104"],
        choices=["basic-300x5", "standard-600x20", "stress-1000x104"],
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    results: dict[str, Any] = {}
    for tier in args.tiers:
        manifest_path = args.out_dir / tier / "dataset-manifest.json"
        ct_path = args.out_dir / tier / "ct.nii"
        if manifest_path.exists() and ct_path.exists():
            cached = json.loads(manifest_path.read_text(encoding="utf-8"))
            if cached.get("seed") == args.seed and cached.get("tier") == tier:
                results[tier] = cached
                continue
        if tier == "stress-1000x104":
            results[tier] = generate_stress_1000x104(args.out_dir, seed=args.seed)
        else:
            results[tier] = ms30.generate_tier(args.out_dir, tier, seed=args.seed)

    sys.stdout.write(json.dumps({"schemaVersion": SCHEMA_VERSION, "tiers": results}, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
