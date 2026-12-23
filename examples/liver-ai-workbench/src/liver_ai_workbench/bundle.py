"""Bundle builder and self-contained storage for 3D MSBG surfaces + liver spatial analysis.

Bundles are plain directories containing:
  - manifest.json  (surfaces metadata, Core ArtifactRefs, model provenance, full liver analysis, optional slice preview)
  - meshes/<key>.msbg  (raw Medical Spatial Binary Geometry v1 files produced by Core VTK `spatial.reconstruct`)
  - slices.webp    (optional tiled CT preview for fast 2D slice lookup alongside 3D)

Because everything is plain JSON + binary MSBG over HTTP, ANY external web app, Electron host,
or iframe consumer can embed the 3D viewer + analysis panel with zero backend coupling.
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


@dataclass(frozen=True)
class BundleSurfaceRecord:
    key: str
    segment_id: str
    label: str
    group: str  # "reference" | "prediction" | "couinaud" | "lesion"
    role: str
    color_rgb: tuple[int, int, int]
    opacity_3d: float
    visible_3d: bool
    msbg_bytes: bytes
    mesh_ref: dict[str, Any] | None
    volume_ml: float
    voxel_count: int
    triangle_count: int
    vertex_count: int
    bounds_lps: dict[str, Any] | None
    couinaud_index: int | None = None


def encode_ct_preview_slices(ct_u8_zyx: np.ndarray, *, max_cols: int = 12) -> tuple[bytes, dict[str, Any]]:
    """Pack ZYX uint8 preview slices into a single tiled WebP sprite sheet for lightweight 2D preview."""
    nz, ny, nx = ct_u8_zyx.shape
    cols = max(1, min(max_cols, int(np.ceil(np.sqrt(nz)))))
    rows = int(np.ceil(nz / cols))
    canvas = np.zeros((rows * ny, cols * nx), dtype=np.uint8)
    for z in range(nz):
        r = z // cols
        c = z % cols
        canvas[r * ny : (r + 1) * ny, c * nx : (c + 1) * nx] = ct_u8_zyx[z]
    buf_io = _bytes_io()
    Image.fromarray(canvas, mode="L").save(buf_io, format="WEBP", quality=75)
    return buf_io.getvalue(), {
        "cols": cols,
        "rows": rows,
        "sliceWidth": int(nx),
        "sliceHeight": int(ny),
        "sliceCount": int(nz),
        "mediaType": "image/webp",
    }


def window_ct_hu_to_u8(ct_hu_zyx: np.ndarray, *, width: float = 360.0, level: float = 75.0) -> np.ndarray:
    low = level - width / 2.0
    scaled = np.clip((ct_hu_zyx.astype(np.float32) - low) / max(1.0, width), 0.0, 1.0)
    return np.rint(scaled * 255.0).astype(np.uint8)


def _bytes_io():
    import io

    return io.BytesIO()


def write_review_bundle(
    bundle_dir: str | Path,
    *,
    case_id: str,
    title: str,
    shape_zyx: tuple[int, int, int],
    voxel_to_world_lps: np.ndarray,
    surfaces: list[BundleSurfaceRecord],
    analysis: dict[str, Any],
    core_refs: dict[str, Any],
    model_info: dict[str, Any] | None = None,
    ct_preview_u8_zyx: np.ndarray | None = None,
) -> dict[str, Any]:
    """Write a self-contained review bundle (manifest.json + meshes/*.msbg + optional slices.webp)."""
    root = Path(bundle_dir)
    meshes_dir = root / "meshes"
    meshes_dir.mkdir(parents=True, exist_ok=True)

    surface_entries: list[dict[str, Any]] = []
    for rec in surfaces:
        if not rec.msbg_bytes or rec.triangle_count == 0:
            continue
        mesh_rel = f"meshes/{rec.key}.msbg"
        (root / mesh_rel).write_bytes(rec.msbg_bytes)
        surface_entries.append(
            {
                "key": rec.key,
                "segmentId": rec.segment_id,
                "label": rec.label,
                "group": rec.group,
                "role": rec.role,
                "colorRgb": list(rec.color_rgb),
                "opacity3D": rec.opacity_3d,
                "visible3D": rec.visible_3d,
                "msbgPath": mesh_rel,
                "byteLength": len(rec.msbg_bytes),
                "meshRef": rec.mesh_ref,
                "volumeMl": round(rec.volume_ml, 3),
                "voxelCount": int(rec.voxel_count),
                "triangleCount": int(rec.triangle_count),
                "vertexCount": int(rec.vertex_count),
                "boundsLPS": rec.bounds_lps,
                "couinaudIndex": rec.couinaud_index,
            }
        )

    slice_preview_meta: dict[str, Any] | None = None
    if ct_preview_u8_zyx is not None:
        webp_bytes, meta = encode_ct_preview_slices(ct_preview_u8_zyx)
        (root / "slices.webp").write_bytes(webp_bytes)
        slice_preview_meta = {**meta, "path": "slices.webp", "byteLength": len(webp_bytes)}

    nz, ny, nx = shape_zyx
    manifest: dict[str, Any] = {
        "schemaVersion": 1,
        "caseId": case_id,
        "title": title,
        "dimensionsXYZ": [int(nx), int(ny), int(nz)],
        "voxelToWorldLPS": [round(float(v), 6) for v in np.asarray(voxel_to_world_lps, dtype=np.float64).ravel()],
        "coreRefs": core_refs,
        "model": model_info,
        "slicePreview": slice_preview_meta,
        "surfaces": surface_entries,
        "analysis": analysis,
    }
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    return manifest


def list_review_bundles(bundles_root: str | Path) -> list[dict[str, Any]]:
    root = Path(bundles_root)
    if not root.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for child in sorted(root.iterdir()):
        manifest_path = child / "manifest.json"
        if child.is_dir() and manifest_path.is_file():
            try:
                data = json.loads(manifest_path.read_text(encoding="utf-8"))
                out.append(
                    {
                        "caseId": data.get("caseId", child.name),
                        "title": data.get("title", child.name),
                        "surfaceCount": len(data.get("surfaces", [])),
                        "hasCouinaud": bool(data.get("analysis", {}).get("resectionPlans")),
                        "model": data.get("model"),
                    }
                )
            except Exception:
                continue
    return out
