"""Read Liver Atlas datasets and emit strictly calibrated NIfTI volumes/masks for Medical Spatial Core.

All arrays are handled in Medical Spatial's canonical ZYX C-contiguous order (`(nz, ny, nx)`),
with 4x4 row-major `voxel_to_world_lps` matrices mapping zero-based voxel center `[x, y, z, 1]`
to patient LPS millimeters. NIfTI outputs convert strictly via `M_ras = diag(-1, -1, 1, 1) @ M_lps`,
transpose ZYX -> XYZ, and populate `xyzt_units = mm` plus consistent `sform` and `qform`.
"""

from __future__ import annotations

import gzip
import io
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from PIL import Image

RAS_TO_LPS_4X4 = np.diag([-1.0, -1.0, 1.0, 1.0]).astype(np.float64)

# Liver Atlas bitfield layout (see D:/Projects/ai4s/liver-atlas/DATA.md)
BIT_REF_LIVER = 1 << 0
BIT_REF_PORTAL = 1 << 1
BIT_REF_HEPATIC = 1 << 2
BIT_REF_TUMOR = 1 << 3
BIT_PLANNED_REMNANT = 1 << 4
BIT_PRED_TUMOR = 1 << 5
BIT_PRED_VESSELS = 1 << 6
BIT_PRED_LIVER = 1 << 7


@dataclass(frozen=True)
class AtlasCaseData:
    case_id: str
    shape_zyx: tuple[int, int, int]
    spacing_zyx_mm: tuple[float, float, float]
    voxel_to_world_lps: np.ndarray  # shape (4, 4), float64
    ct_hu_zyx: np.ndarray  # int16 (approximate HU reconstructed from windowed WebP preview)
    ct_u8_zyx: np.ndarray  # uint8 [0..255] original windowed preview slices
    tags_u16_zyx: np.ndarray  # uint16 Liver Atlas bitfield
    lesion_bits_u8_zyx: np.ndarray | None  # optional uint8 per-lesion bitfield (cases 01..03)
    lesion_count: int
    metadata: dict[str, Any]

    @property
    def ref_liver(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_REF_LIVER) != 0

    @property
    def ref_portal(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_REF_PORTAL) != 0

    @property
    def ref_hepatic(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_REF_HEPATIC) != 0

    @property
    def ref_tumor_union(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_REF_TUMOR) != 0

    @property
    def planned_remnant(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_PLANNED_REMNANT) != 0

    @property
    def pred_tumor(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_PRED_TUMOR) != 0

    @property
    def pred_vessels(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_PRED_VESSELS) != 0

    @property
    def pred_liver(self) -> np.ndarray:
        return (self.tags_u16_zyx & BIT_PRED_LIVER) != 0

    @property
    def couinaud_adjusted_zyx(self) -> np.ndarray:
        """Adjusted Couinaud segment labels 1..8 (0 outside reference liver)."""
        return ((self.tags_u16_zyx >> 8) & 0x0F).astype(np.uint8)

    @property
    def couinaud_raw_zyx(self) -> np.ndarray:
        """Raw predicted Couinaud segment labels 1..8."""
        return ((self.tags_u16_zyx >> 12) & 0x0F).astype(np.uint8)

    @property
    def has_couinaud_segments(self) -> bool:
        return bool(np.any(self.couinaud_adjusted_zyx > 0))

    def individual_lesions(self) -> list[tuple[str, np.ndarray]]:
        """Return individual lesion binary masks (preserving overlaps when -labels.bits exists)."""
        if self.lesion_bits_u8_zyx is not None and self.lesion_count > 0:
            result: list[tuple[str, np.ndarray]] = []
            for idx in range(self.lesion_count):
                mask = (self.lesion_bits_u8_zyx & (1 << idx)) != 0
                result.append((f"Lesion_{idx + 1:02d}", mask))
            return result
        if np.any(self.ref_tumor_union):
            return [("Lesion_01", self.ref_tumor_union)]
        return []


def lps_to_ras_affine(voxel_to_world_lps: np.ndarray) -> np.ndarray:
    mat = np.asarray(voxel_to_world_lps, dtype=np.float64).reshape((4, 4))
    return RAS_TO_LPS_4X4 @ mat


def ras_to_lps_affine(voxel_to_world_ras: np.ndarray) -> np.ndarray:
    mat = np.asarray(voxel_to_world_ras, dtype=np.float64).reshape((4, 4))
    return RAS_TO_LPS_4X4 @ mat


def write_nifti_from_zyx(
    data_zyx: np.ndarray,
    voxel_to_world_lps: np.ndarray,
    output_path: str | Path,
    *,
    dtype: np.dtype[Any] | type[Any] | str | None = None,
) -> Path:
    """Write a ZYX array into a strictly calibrated NIfTI-1 file accepted by Medical Spatial Core."""
    arr = np.asarray(data_zyx)
    if arr.ndim != 3:
        raise ValueError(f"Expected 3D ZYX array, got shape {arr.shape}.")
    if dtype is not None:
        arr = arr.astype(dtype, copy=False)
    arr_xyz = np.ascontiguousarray(arr.transpose(2, 1, 0))
    affine_ras = lps_to_ras_affine(voxel_to_world_lps)

    img = nib.Nifti1Image(arr_xyz, affine_ras)
    img.header.set_xyzt_units(xyz="mm")
    img.set_sform(affine_ras, code=1)
    # Only set qform when linear 3x3 has negligible shear; orthogonal matrices match sform exactly.
    lin = affine_ras[:3, :3]
    norms = np.linalg.norm(lin, axis=0)
    if np.all(norms > 0):
        u = lin / norms
        gram = u.T @ u
        off_diag = np.max(np.abs(gram - np.eye(3)))
        if off_diag < 1e-4:
            img.set_qform(affine_ras, code=1)
        else:
            img.set_qform(affine_ras, code=0)

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    nib.save(img, str(out))
    return out


def nifti_bytes_from_zyx(
    data_zyx: np.ndarray,
    voxel_to_world_lps: np.ndarray,
    *,
    dtype: np.dtype[Any] | type[Any] | str | None = None,
) -> bytes:
    """Serialize a ZYX array directly into gzip-compressed NIfTI-1 (.nii.gz) bytes in memory."""
    arr = np.asarray(data_zyx)
    if arr.ndim != 3:
        raise ValueError(f"Expected 3D ZYX array, got shape {arr.shape}.")
    if dtype is not None:
        arr = arr.astype(dtype, copy=False)
    arr_xyz = np.ascontiguousarray(arr.transpose(2, 1, 0))
    affine_ras = lps_to_ras_affine(voxel_to_world_lps)

    img = nib.Nifti1Image(arr_xyz, affine_ras)
    img.header.set_xyzt_units(xyz="mm")
    img.set_sform(affine_ras, code=1)
    lin = affine_ras[:3, :3]
    norms = np.linalg.norm(lin, axis=0)
    if np.all(norms > 0):
        u = lin / norms
        if np.max(np.abs(u.T @ u - np.eye(3))) < 1e-4:
            img.set_qform(affine_ras, code=1)
        else:
            img.set_qform(affine_ras, code=0)

    raw_buf = io.BytesIO()
    file_map = img.make_file_map({"image": raw_buf})
    img.to_file_map(file_map)
    return gzip.compress(raw_buf.getvalue(), compresslevel=3, mtime=0)


def read_nifti_as_zyx(nifti_path: str | Path) -> tuple[np.ndarray, np.ndarray]:
    """Read a NIfTI file and return (data_zyx, voxel_to_world_lps)."""
    img = nib.load(str(nifti_path))
    data_xyz = np.asarray(img.dataobj)
    if data_xyz.ndim > 3:
        data_xyz = np.squeeze(data_xyz)
    if data_xyz.ndim != 3:
        raise ValueError(f"Expected 3D NIfTI volume, got shape {data_xyz.shape}.")
    data_zyx = np.ascontiguousarray(data_xyz.transpose(2, 1, 0))
    affine_lps = ras_to_lps_affine(img.affine)
    return data_zyx, affine_lps


def _decode_webp_tiles(webp_path: Path, shape_zyx: tuple[int, int, int], cols: int) -> np.ndarray:
    nz, ny, nx = shape_zyx
    with Image.open(webp_path) as im:
        gray = np.asarray(im.convert("L"), dtype=np.uint8)
    slices = np.zeros((nz, ny, nx), dtype=np.uint8)
    for z in range(nz):
        r = z // cols
        c = z % cols
        slices[z] = gray[r * ny : (r + 1) * ny, c * nx : (c + 1) * nx]
    return slices


def resolve_atlas_data_dir(atlas_path: str | Path) -> Path:
    """Accept either a liver-atlas repo root or its public/data directory."""
    p = Path(atlas_path).expanduser().resolve()
    if (p / "cases.json").is_file():
        return p
    if (p / "public" / "data" / "cases.json").is_file():
        return p / "public" / "data"
    raise FileNotFoundError(
        f"Could not find cases.json under {p} or {p / 'public' / 'data'}."
    )


def load_atlas_case(atlas_path: str | Path, case_id: str = "case01") -> AtlasCaseData:
    """Load a public case from liver-atlas/public/data into canonical ZYX + LPS mm geometry."""
    data_dir = resolve_atlas_data_dir(atlas_path)
    cases = json.loads((data_dir / "cases.json").read_text(encoding="utf-8"))
    if case_id not in cases:
        available = ", ".join(sorted(cases.keys()))
        raise KeyError(f"Unknown atlas case '{case_id}'. Available: {available}")

    meta = cases[case_id]
    nz, ny, nx = (int(meta["shape"][0]), int(meta["shape"][1]), int(meta["shape"][2]))
    sz, sy, sx = (float(meta["sp"][0]), float(meta["sp"][1]), float(meta["sp"][2]))
    cols = int(meta["cols"])

    tags_raw = gzip.decompress((data_dir / f"{case_id}.mask").read_bytes())
    tags_u16 = np.frombuffer(tags_raw, dtype="<u2").reshape((nz, ny, nx)).copy()

    labels_path = data_dir / f"{case_id}-labels.bits"
    lesion_bits: np.ndarray | None = None
    if labels_path.is_file():
        labels_raw = gzip.decompress(labels_path.read_bytes())
        lesion_bits = np.frombuffer(labels_raw, dtype=np.uint8).reshape((nz, ny, nx)).copy()

    ct_u8 = _decode_webp_tiles(data_dir / f"{case_id}.webp", (nz, ny, nx), cols)
    # Liver Atlas windowed previews used W=360, L=75 -> [L - W/2, L + W/2] = [-105, +255] HU.
    ct_hu = np.rint(ct_u8.astype(np.float32) / 255.0 * 360.0 - 105.0).astype(np.int16)

    voxel_to_world_lps = np.diag([sx, sy, sz, 1.0]).astype(np.float64)
    return AtlasCaseData(
        case_id=case_id,
        shape_zyx=(nz, ny, nx),
        spacing_zyx_mm=(sz, sy, sx),
        voxel_to_world_lps=voxel_to_world_lps,
        ct_hu_zyx=ct_hu,
        ct_u8_zyx=ct_u8,
        tags_u16_zyx=tags_u16,
        lesion_bits_u8_zyx=lesion_bits,
        lesion_count=len(meta.get("lesions", [])),
        metadata=meta,
    )
