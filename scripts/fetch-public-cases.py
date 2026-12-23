# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "numpy>=2.0",
#   "pillow>=10.4",
# ]
# ///
"""Fetch and verify real public clinical CT cases (respecting OS proxy settings automatically).

Supported subcommands:
  liver-atlas  Fetch real CRLM liver CT + 5-structure anatomical masks from public Liver Atlas
               release (~2 MB, CC BY 4.0) and emit calibrated NIfTI-1 (.nii.gz) files.
  idc-lung1    Fetch & SHA-256 verify real 512x512x75 thoracic DICOM CT + 5-segment DICOM SEG
               from NCI IDC public AWS S3 (CC BY 3.0) in parallel.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import gzip
import hashlib
import json
from pathlib import Path
import struct
import sys
import time
import urllib.request

import numpy as np
from PIL import Image

LIVER_ATLAS_RAW_BASE = "https://raw.githubusercontent.com/CaiZongyuan/liver-atlas/main/public/data"
IDC_S3_BASE = "https://idc-open-data-cr.s3.amazonaws.com/"


def _download_bytes(url: str, timeout: int = 120, retries: int = 4) -> bytes:
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "medical-spatial-case-fetch/1.0"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(1.5 * attempt)
    raise RuntimeError(f"Failed to download {url} after {retries} attempts: {last_err}") from last_err


def _write_nifti_gz(data_zyx: np.ndarray, spacing_xyz: tuple[float, float, float], out_path: Path) -> None:
    """Write a calibrated NIfTI-1 (.nii.gz) accepted by Medical Spatial Core (LPS->RAS+, mm, sform+qform)."""
    nz, ny, nx = data_zyx.shape
    sx, sy, sz = spacing_xyz

    if data_zyx.dtype == np.int16:
        dtype_code, bitpix = 4, 16
        arr = np.ascontiguousarray(data_zyx, dtype="<i2")
    else:
        dtype_code, bitpix = 2, 8
        arr = np.ascontiguousarray(data_zyx, dtype=np.uint8)

    # Diagonal RAS+ affine = diag(-sx, -sy, +sz, 1) <=> LPS diag(+sx, +sy, +sz, 1)
    # Quaternion (0, 0, 1) with qfac=+1 represents 180-deg rotation around Z -> diag(-1, -1, 1)
    header = bytearray(352)
    struct.pack_into("<i", header, 0, 348)
    struct.pack_into("<8h", header, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<hh", header, 70, dtype_code, bitpix)
    struct.pack_into("<8f", header, 76, 1.0, sx, sy, sz, 1.0, 1.0, 1.0, 1.0)
    struct.pack_into("<fff", header, 108, 352.0, 1.0, 0.0)
    header[123] = 2  # xyzt_units = mm
    struct.pack_into("<hh", header, 252, 1, 1)  # qform_code=1, sform_code=1
    struct.pack_into("<6f", header, 256, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0)
    struct.pack_into("<4f", header, 280, -sx, 0.0, 0.0, 0.0)
    struct.pack_into("<4f", header, 296, 0.0, -sy, 0.0, 0.0)
    struct.pack_into("<4f", header, 312, 0.0, 0.0, sz, 0.0)
    header[344:348] = b"n+1\x00"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(out_path, "wb", compresslevel=3) as gz:
        gz.write(header)
        gz.write(arr.tobytes())


def _cmd_liver_atlas(args: argparse.Namespace) -> int:
    case_id = args.case
    cache_dir = Path(args.cache).expanduser().resolve()
    out_dir = Path(args.out).expanduser().resolve()
    cache_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Prefer explicit local directory if provided and intact; otherwise fetch from public GitHub release.
    source_dir: Path | None = None
    if args.local_dir:
        cand = Path(args.local_dir).expanduser().resolve()
        if (cand / f"{case_id}.mask").is_file() and (cand / f"{case_id}.webp").is_file():
            source_dir = cand
        elif (cand / "public" / "data" / f"{case_id}.mask").is_file():
            source_dir = cand / "public" / "data"

    if source_dir is None:
        source_dir = cache_dir
        for fname in ("cases.json", f"{case_id}.mask", f"{case_id}.webp"):
            dst = cache_dir / fname
            if not dst.is_file() or dst.stat().st_size == 0:
                print(f"[fetch] Downloading {fname} from public Liver Atlas release...", file=sys.stderr, flush=True)
                dst.write_bytes(_download_bytes(f"{LIVER_ATLAS_RAW_BASE}/{fname}"))

    cases = json.loads((source_dir / "cases.json").read_text(encoding="utf-8"))
    if case_id not in cases:
        raise KeyError(f"Case '{case_id}' not found in cases.json")
    meta = cases[case_id]
    nz, ny, nx = int(meta["shape"][0]), int(meta["shape"][1]), int(meta["shape"][2])
    sz, sy, sx = float(meta["sp"][0]), float(meta["sp"][1]), float(meta["sp"][2])
    cols = int(meta["cols"])

    tags = np.frombuffer(gzip.decompress((source_dir / f"{case_id}.mask").read_bytes()), dtype="<u2").reshape((nz, ny, nx))

    with Image.open(source_dir / f"{case_id}.webp") as im:
        gray = np.asarray(im.convert("L"), dtype=np.uint8)
    slices = np.zeros((nz, ny, nx), dtype=np.uint8)
    for z in range(nz):
        r, c = divmod(z, cols)
        slices[z] = gray[r * ny : (r + 1) * ny, c * nx : (c + 1) * nx]
    # Liver Atlas windowed previews used W=360, L=75 -> [-105, +255] HU.
    ct_hu = np.rint(slices.astype(np.float32) / 255.0 * 360.0 - 105.0).astype(np.int16)

    spacing_xyz = (sx, sy, sz)
    ct_file = out_dir / f"{case_id}_ct.nii.gz"
    _write_nifti_gz(ct_hu, spacing_xyz, ct_file)

    segments_meta = [
        ("liver", 1, "Liver", (tags & 1) != 0),
        ("portal-vein", 2, "Portal Vein", (tags & 2) != 0),
        ("hepatic-vein", 3, "Hepatic Vein", (tags & 4) != 0),
        ("tumor-1", 4, "Tumor_1", (tags & 8) != 0),
        ("liver-remnant", 5, "Liver Remnant", (tags & 16) != 0),
    ]
    exported_segments = []
    for seg_id, seg_num, label, mask_bool in segments_meta:
        vox = int(np.count_nonzero(mask_bool))
        if vox == 0:
            continue
        fname = f"{case_id}_{seg_id}.nii.gz"
        _write_nifti_gz(mask_bool.astype(np.uint8), spacing_xyz, out_dir / fname)
        exported_segments.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": label,
                "fileName": fname,
                "voxelCount": vox,
            }
        )

    print(
        json.dumps(
            {
                "caseId": case_id,
                "ctFileName": ct_file.name,
                "outDir": str(out_dir),
                "dimensionsXYZ": [nx, ny, nz],
                "spacingMm": [sx, sy, sz],
                "segments": exported_segments,
            }
        )
    )
    return 0


def _cmd_idc_lung1(args: argparse.Namespace) -> int:
    manifest_path = Path(args.manifest).expanduser().resolve()
    out_dir = Path(args.out).expanduser().resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    ct_entries = manifest["series"]["ct"]["instances"]
    seg_entries = manifest["series"]["seg"]["instances"]
    all_items = [
        (e["relativePath"], e["s3Key"], e["sha256"])
        for e in [*ct_entries, *seg_entries]
    ]

    def _fetch_one(item: tuple[str, str, str]) -> str:
        rel, s3_key, expected_sha = item
        dest = out_dir / rel
        if dest.is_file() and hashlib.sha256(dest.read_bytes()).hexdigest() == expected_sha:
            return rel
        raw = _download_bytes(IDC_S3_BASE + s3_key, timeout=120)
        if hashlib.sha256(raw).hexdigest() != expected_sha:
            raise RuntimeError(f"SHA-256 mismatch for {rel}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".dcm.tmp")
        tmp.write_bytes(raw)
        tmp.replace(dest)
        return rel

    done = 0
    total = len(all_items)
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(_fetch_one, item) for item in all_items]
        for fut in as_completed(futures):
            fut.result()
            done += 1
            if done % 15 == 0 or done == total:
                print(f"[fetch] IDC LUNG1-215 verified {done}/{total} DICOM files", file=sys.stderr, flush=True)

    print(json.dumps({"status": "ok", "fixtureId": manifest["fixtureId"], "filesVerified": done}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_atlas = sub.add_parser("liver-atlas")
    p_atlas.add_argument("--case", default="case01")
    p_atlas.add_argument("--cache", required=True)
    p_atlas.add_argument("--out", required=True)
    p_atlas.add_argument("--local-dir", default=None)

    p_lung = sub.add_parser("idc-lung1")
    p_lung.add_argument("--manifest", required=True)
    p_lung.add_argument("--out", required=True)

    args = parser.parse_args()
    if args.cmd == "liver-atlas":
        return _cmd_liver_atlas(args)
    if args.cmd == "idc-lung1":
        return _cmd_idc_lung1(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
