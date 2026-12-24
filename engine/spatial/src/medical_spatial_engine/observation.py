"""Headless 2D observation engine (MS-19 / OBS-01).

Implements zero-browser headless rendering & exact pixel-center LPS back-projection:
- `image.slice`: axial, coronal, sagittal lossless PNG slice with rotation, flip, scale, W/L
- `image.crop`: high-resolution ROI crop (explicit native bounds or centerLPS + sizePx/extentMm)
  with edge clamping, actual/requested voxel bounds, and exact pixel-center affine tracking
- `image.sample`: calibrated raw intensity sampling (100% independent of display W/L) for
  patient LPS points, voxel indices, and bounded 3D ROIs
- `segmentation.overlay`: volume + multi-segment D05 Zstd checkpoint RGB overlay with strict
  volume/segmentation spatial grid validation (SPATIAL_MISMATCH) and overlap pixel reporting

Zero external image-encoding dependencies: lossless grayscale (color type 0) and RGB
(color type 2) PNG encoding is performed using Python stdlib `zlib` + `struct`.
"""

from __future__ import annotations

import hashlib
import math
import mmap
import pathlib
import struct
import zlib
from collections.abc import Callable
from contextlib import contextmanager
from typing import Any, Iterator

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
)
from .geometry import (
    DEFAULT_GEOMETRY_TOLERANCE_MM,
    DTYPE_SPECS,
    SCHEMA_VERSION,
    GeometryValidationError,
    check_schema_version,
    compare_grids,
    invert_affine_4x4,
    validate_regular_grid,
)
from .mask_codec import MaskCodecError, validate_mask_checkpoint_manifest
from .seg_import import _read_and_verify_chunk_from_file

DEFAULT_MAX_OBSERVATION_PIXELS = 4_194_304  # 2048 x 2048
DEFAULT_MAX_OBSERVATION_SCALE_FACTOR = 8.0
DEFAULT_MAX_SAMPLE_POINTS = 4_096
DEFAULT_MAX_SAMPLE_ROI_VOXELS = 2_000_000
DEFAULT_MAX_MONTAGE_TILES = 64
DEFAULT_OVERVIEW_MAX_EDGE_PX = 256

DEFAULT_SEGMENT_PALETTE: tuple[tuple[int, int, int], ...] = (
    (46, 204, 113),   # emerald (e.g. Liver)
    (231, 76, 60),    # crimson (e.g. Tumor_1)
    (52, 152, 219),   # azure
    (241, 196, 15),   # amber
    (155, 89, 182),   # amethyst
    (26, 188, 156),   # turquoise
    (230, 126, 34),   # carrot
    (236, 112, 163),  # rose
)

LE_NUMPY_DTYPES: dict[str, np.dtype[Any]] = {
    "uint8": np.dtype("<u1"),
    "int16": np.dtype("<i2"),
    "uint16": np.dtype("<u2"),
    "float32": np.dtype("<f4"),
}


class ObservationError(Exception):
    """Structured headless observation error (never leaks local filesystem paths)."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        suggestions: list[str] | None = None,
    ) -> None:
        clean_message = sanitize_public_text(message, "Observation operation failed.")
        super().__init__(clean_message)
        self.code = code
        self.message = clean_message
        self.details = details
        self.retryable = retryable
        self.suggestions = suggestions

    def to_error_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.details is not None:
            out["details"] = self.details
        if self.suggestions is not None:
            out["suggestions"] = self.suggestions
        return out


# --- Pure Stdlib Lossless PNG Encoder (RFC 2083) ---

def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type)
    crc = zlib.crc32(data, crc) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def encode_png_gray_u8(gray: np.ndarray) -> bytes:
    """Encode a 2D (H, W) uint8 array into standard 8-bit grayscale lossless PNG."""
    if gray.ndim != 2 or gray.dtype != np.uint8:
        raise ValueError("encode_png_gray_u8 expects a 2D uint8 array.")
    h, w = int(gray.shape[0]), int(gray.shape[1])
    if h < 1 or w < 1:
        raise ValueError("PNG image dimensions must be positive.")
    raw = np.empty((h, w + 1), dtype=np.uint8)
    raw[:, 0] = 0
    raw[:, 1:] = np.ascontiguousarray(gray)
    compressed = zlib.compress(raw.tobytes(), level=6)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def encode_png_rgb_u8(rgb: np.ndarray) -> bytes:
    """Encode a 3D (H, W, 3) uint8 array into standard 8-bit RGB lossless PNG."""
    if rgb.ndim != 3 or rgb.shape[2] != 3 or rgb.dtype != np.uint8:
        raise ValueError("encode_png_rgb_u8 expects a 3D (H, W, 3) uint8 array.")
    h, w = int(rgb.shape[0]), int(rgb.shape[1])
    if h < 1 or w < 1:
        raise ValueError("PNG image dimensions must be positive.")
    flat = np.ascontiguousarray(rgb).reshape((h, w * 3))
    raw = np.empty((h, w * 3 + 1), dtype=np.uint8)
    raw[:, 0] = 0
    raw[:, 1:] = flat
    compressed = zlib.compress(raw.tobytes(), level=6)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


# --- Pure Back-Projection Helpers (parity with @medical-spatial/contracts) ---

def pixel_to_world_lps(
    origin_lps: list[float] | np.ndarray,
    step_u_lps: list[float] | np.ndarray,
    step_v_lps: list[float] | np.ndarray,
    u: float,
    v: float,
) -> list[float]:
    o = np.asarray(origin_lps, dtype=np.float64)
    su = np.asarray(step_u_lps, dtype=np.float64)
    sv = np.asarray(step_v_lps, dtype=np.float64)
    pt = o + float(u) * su + float(v) * sv
    return [_norm_zero(float(pt[0])), _norm_zero(float(pt[1])), _norm_zero(float(pt[2]))]


def world_lps_to_pixel(
    origin_lps: list[float] | np.ndarray,
    step_u_lps: list[float] | np.ndarray,
    step_v_lps: list[float] | np.ndarray,
    width_px: int,
    height_px: int,
    world_lps: list[float] | np.ndarray,
) -> dict[str, Any]:
    o = np.asarray(origin_lps, dtype=np.float64)
    su = np.asarray(step_u_lps, dtype=np.float64)
    sv = np.asarray(step_v_lps, dtype=np.float64)
    p = np.asarray(world_lps, dtype=np.float64)
    d = p - o

    a = float(np.dot(su, su))
    b = float(np.dot(su, sv))
    c = float(np.dot(sv, sv))
    det = a * c - b * b
    if not math.isfinite(det) or abs(det) <= 1e-18:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "Observation plane basis vectors are degenerate.",
        )

    du = float(np.dot(d, su))
    dv = float(np.dot(d, sv))
    u = _norm_zero((c * du - b * dv) / det)
    v = _norm_zero((a * dv - b * du) / det)
    projected = pixel_to_world_lps(o, su, sv, u, v)
    dist = float(np.linalg.norm(p - np.asarray(projected, dtype=np.float64)))
    in_bounds = (-0.5 <= u <= width_px - 0.5) and (-0.5 <= v <= height_px - 0.5)
    return {
        "u": u,
        "v": v,
        "inBounds": in_bounds,
        "planeDistanceMm": _norm_zero(dist),
        "projectedLPS": projected,
    }


def apply_provider_downsample_mapping(
    origin_lps: list[float] | np.ndarray,
    step_u_lps: list[float] | np.ndarray,
    step_v_lps: list[float] | np.ndarray,
    width_px: int,
    height_px: int,
    delivered_width_px: int,
    delivered_height_px: int,
) -> dict[str, Any]:
    """Exact subpixel-center affine update when a provider/adapter resizes an observation."""
    if delivered_width_px < 1 or delivered_height_px < 1:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "deliveredWidthPx and deliveredHeightPx must be positive integers.",
        )
    o = np.asarray(origin_lps, dtype=np.float64)
    su = np.asarray(step_u_lps, dtype=np.float64)
    sv = np.asarray(step_v_lps, dtype=np.float64)
    s_u = float(delivered_width_px) / float(width_px)
    s_v = float(delivered_height_px) / float(height_px)
    o_d = o + (0.5 / s_u - 0.5) * su + (0.5 / s_v - 0.5) * sv
    su_d = su / s_u
    sv_d = sv / s_v
    return {
        "widthPx": int(delivered_width_px),
        "heightPx": int(delivered_height_px),
        "renderedWidthPx": int(width_px),
        "renderedHeightPx": int(height_px),
        "deliveredWidthPx": int(delivered_width_px),
        "deliveredHeightPx": int(delivered_height_px),
        "providerDownsampleRatioU": _norm_zero(s_u),
        "providerDownsampleRatioV": _norm_zero(s_v),
        "providerDownsampleRatio": _norm_zero(min(s_u, s_v)),
        "originLPS": _vec3_out(o_d),
        "stepULPS": _vec3_out(su_d),
        "stepVLPS": _vec3_out(sv_d),
    }


def montage_pixel_to_world_lps(
    tiles: list[dict[str, Any]],
    u: float,
    v: float,
) -> dict[str, Any]:
    """Map composite montage pixel (u, v) to patient LPS via tile pixelRect & affine."""
    if not (_is_finite_num(u) and _is_finite_num(v)):
        return {
            "ok": False,
            "reason": "OUT_OF_TILE_BOUNDS",
            "message": "Montage pixel coordinates (u, v) must be finite numbers.",
        }
    uf = float(u)
    vf = float(v)
    for tile in tiles:
        rect = tile["pixelRect"]
        local_u = uf - float(rect["x"])
        local_v = vf - float(rect["y"])
        if (
            -0.5 <= local_u <= float(rect["width"]) - 0.5
            and -0.5 <= local_v <= float(rect["height"]) - 0.5
        ):
            if tile.get("missingFrame"):
                return {
                    "ok": False,
                    "reason": "MISSING_FRAME",
                    "message": f"Montage tile {tile['tileIndex']} (sliceIndex={tile['sliceIndex']}) is missing.",
                    "tileIndex": int(tile["tileIndex"]),
                    "sliceIndex": int(tile["sliceIndex"]),
                }
            return {
                "ok": True,
                "tileIndex": int(tile["tileIndex"]),
                "row": int(tile["row"]),
                "col": int(tile["col"]),
                "plane": str(tile["plane"]),
                "sliceIndex": int(tile["sliceIndex"]),
                "localU": _norm_zero(local_u),
                "localV": _norm_zero(local_v),
                "worldLPS": pixel_to_world_lps(
                    tile["originLPS"],
                    tile["stepULPS"],
                    tile["stepVLPS"],
                    local_u,
                    local_v,
                ),
                "suitableForPreciseWrite": bool(tile.get("suitableForPreciseWrite", False)),
            }
    return {
        "ok": False,
        "reason": "OUT_OF_TILE_BOUNDS",
        "message": f"Montage pixel ({uf}, {vf}) falls outside all tile bounds.",
    }


# --- Validation & Volume Helpers ---

def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_num(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(float(value))


def _vec3_out(vec: np.ndarray) -> list[float]:
    return [_norm_zero(float(vec[0])), _norm_zero(float(vec[1])), _norm_zero(float(vec[2]))]


def _validate_volume_spec(
    raw_volume: Any,
    *,
    allowed_input_root: str | pathlib.Path | None = None,
) -> dict[str, Any]:
    if not isinstance(raw_volume, dict):
        raise ObservationError(
            "INVALID_ARGUMENT",
            "volume specification must be a JSON object.",
            details={"field": "volume"},
        )

    try:
        grid = validate_regular_grid(raw_volume.get("regularGrid"))
    except GeometryValidationError as exc:
        raise ObservationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    raw_path = raw_volume.get("volumeBinaryPath")
    extra_roots = [("allowedInputRoot", allowed_input_root)] if allowed_input_root else None
    try:
        resolved_path = _resolve_authorized_path(
            raw_path,
            allowed_root=None,
            label="volumeBinaryPath",
            extra_roots=extra_roots,
        )
    except DicomDecodeError as exc:
        raise ObservationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    if not resolved_path.exists() or not resolved_path.is_file():
        raise ObservationError(
            "CORRUPT_ASSET",
            "Volume binary asset file is missing from storage.",
            details={"reason": "MISSING_VOLUME_ASSET"},
        )

    nx, ny, nz = [int(v) for v in grid["dimensionsXYZ"]]
    dtype_name = str(grid["dtype"])
    _, bpp = DTYPE_SPECS[dtype_name]
    expected_bytes = nx * ny * nz * bpp
    actual_bytes = int(resolved_path.stat().st_size)
    if actual_bytes != expected_bytes:
        raise ObservationError(
            "CORRUPT_ASSET",
            f"Volume binary byte length {actual_bytes} does not match expected {expected_bytes}.",
            details={
                "reason": "VOLUME_BYTE_LENGTH_MISMATCH",
                "expectedByteLength": expected_bytes,
                "actualByteLength": actual_bytes,
            },
        )

    default_slope = raw_volume.get("rescaleSlope")
    default_intercept = raw_volume.get("rescaleIntercept")
    slope_val = float(default_slope) if _is_finite_num(default_slope) else 1.0
    intercept_val = float(default_intercept) if _is_finite_num(default_intercept) else 0.0
    if slope_val == 0.0:
        slope_val = 1.0

    slopes = np.full(nz, slope_val, dtype=np.float64)
    intercepts = np.full(nz, intercept_val, dtype=np.float64)

    raw_slice_rescale = raw_volume.get("sliceRescale")
    if isinstance(raw_slice_rescale, list) and len(raw_slice_rescale) > 0:
        for entry in raw_slice_rescale:
            if not isinstance(entry, dict):
                continue
            zi = entry.get("zIndex")
            sl = entry.get("slope")
            ic = entry.get("intercept")
            if _is_strict_int(zi) and 0 <= zi < nz and _is_finite_num(sl) and _is_finite_num(ic):
                slopes[zi] = float(sl)
                intercepts[zi] = float(ic)

    raw_unit = raw_volume.get("intensityUnit")
    intensity_unit = raw_unit if isinstance(raw_unit, str) and raw_unit.strip() else None
    raw_modality = raw_volume.get("modality")
    modality = raw_modality.strip() if isinstance(raw_modality, str) and raw_modality.strip() else None
    raw_dw = raw_volume.get("displayWindow")
    display_window = raw_dw if isinstance(raw_dw, dict) else None

    v2w = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    w2v = invert_affine_4x4(v2w)

    return {
        "grid": grid,
        "dims": (nx, ny, nz),
        "dtype": dtype_name,
        "npDtype": LE_NUMPY_DTYPES[dtype_name],
        "path": resolved_path,
        "v2w": v2w,
        "w2v": w2v,
        "slopes": slopes,
        "intercepts": intercepts,
        "unit": intensity_unit,
        "modality": modality,
        "displayWindow": display_window,
        "frameId": str(grid["spatial"]["frameId"]),
    }


class _VolumeReader:
    """Read-only mmap volume reader that never exposes raw mmap-backed views outside its methods."""

    def __init__(self, vol: dict[str, Any]) -> None:
        self._vol = vol
        self._fh: Any = None
        self._mm: mmap.mmap | None = None

    def __enter__(self) -> _VolumeReader:
        self._fh = self._vol["path"].open("rb")
        self._mm = mmap.mmap(self._fh.fileno(), 0, access=mmap.ACCESS_READ)
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._mm is not None:
            self._mm.close()
            self._mm = None
        if self._fh is not None:
            self._fh.close()
            self._fh = None

    def _view(self) -> np.ndarray:
        assert self._mm is not None
        nx, ny, nz = self._vol["dims"]
        return np.frombuffer(self._mm, dtype=self._vol["npDtype"]).reshape((nz, ny, nx))

    def read_plane_crop_calibrated(
        self,
        plane: str,
        slice_index: int,
        u0: int,
        u1: int,
        v0: int,
        v1: int,
    ) -> np.ndarray:
        slopes: np.ndarray = self._vol["slopes"]
        intercepts: np.ndarray = self._vol["intercepts"]
        view = self._view()
        try:
            if plane == "axial":
                raw = np.array(view[slice_index, v0:v1, u0:u1], dtype=np.float64, copy=True)
                return raw * slopes[slice_index] + intercepts[slice_index]
            if plane == "coronal":
                raw = np.array(view[v0:v1, slice_index, u0:u1], dtype=np.float64, copy=True)
                return raw * slopes[v0:v1, None] + intercepts[v0:v1, None]
            raw = np.array(view[v0:v1, u0:u1, slice_index], dtype=np.float64, copy=True)
            return raw * slopes[v0:v1, None] + intercepts[v0:v1, None]
        finally:
            del view

    def read_voxel_raw(self, x: int, y: int, z: int) -> float:
        view = self._view()
        try:
            return float(view[z, y, x])
        finally:
            del view

    def read_roi_raw(self, x0: int, x1: int, y0: int, y1: int, z0: int, z1: int) -> np.ndarray:
        view = self._view()
        try:
            return np.array(view[z0:z1, y0:y1, x0:x1], dtype=np.float64, copy=True)
        finally:
            del view


@contextmanager
def _open_volume_view(vol: dict[str, Any]) -> Iterator[_VolumeReader]:
    with _VolumeReader(vol) as reader:
        yield reader


def _resolve_output_dir(
    raw_output_dir: Any,
    *,
    allowed_output_root: str | pathlib.Path | None = None,
) -> pathlib.Path:
    extra_roots = [("allowedOutputRoot", allowed_output_root)] if allowed_output_root else None
    try:
        return _resolve_authorized_path(
            raw_output_dir,
            allowed_root=None,
            label="outputDir",
            extra_roots=extra_roots,
        )
    except DicomDecodeError as exc:
        raise ObservationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _extract_calibrated_plane_crop(
    reader: _VolumeReader,
    vol: dict[str, Any],
    plane: str,
    slice_index: int,
    u0: int,
    u1: int,
    v0: int,
    v1: int,
) -> np.ndarray:
    """Extract float64 calibrated 2D plane crop (shape [v1-v0, u1-u0]) for axial/coronal/sagittal."""
    return reader.read_plane_crop_calibrated(plane, slice_index, u0, u1, v0, v1)


def _resolve_window_level(
    calibrated: np.ndarray | None,
    intensity_unit: str | None,
    raw_ww: Any,
    raw_wl: Any,
    *,
    display_window: dict[str, Any] | None = None,
) -> tuple[float, float, str]:
    has_ww = _is_finite_num(raw_ww)
    has_wl = _is_finite_num(raw_wl)
    if has_ww:
        ww = float(raw_ww)
        if ww <= 0.0:
            raise ObservationError(
                "INVALID_ARGUMENT",
                "windowWidth must be a positive finite number.",
                details={"field": "windowWidth"},
            )
    else:
        ww = None

    wl = float(raw_wl) if has_wl else None

    if ww is not None and wl is not None:
        return ww, wl, "explicit"

    if intensity_unit == "HU":
        return (
            ww if ww is not None else 400.0,
            wl if wl is not None else 40.0,
            "ct_default",
        )

    if isinstance(display_window, dict):
        rec_ww = display_window.get("recommendedWindowWidth")
        rec_wl = display_window.get("recommendedWindowLevel")
        if _is_finite_num(rec_ww) and float(rec_ww) > 0.0 and _is_finite_num(rec_wl):
            src = str(display_window.get("source") or "display_window")
            return (
                ww if ww is not None else float(rec_ww),
                wl if wl is not None else float(rec_wl),
                src,
            )

    if calibrated is not None and calibrated.size > 0:
        h, w = int(calibrated.shape[0]), int(calibrated.shape[1])
        y0, y1 = (h // 4, max(h // 4 + 1, h - h // 4)) if h >= 4 else (0, h)
        x0, x1 = (w // 4, max(w // 4 + 1, w - w // 4)) if w >= 4 else (0, w)
        center = calibrated[y0:y1, x0:x1]
        finite_center = center[np.isfinite(center)]
        if finite_center.size > 0:
            c_min = float(np.min(finite_center))
            nonzero = finite_center[np.abs(finite_center) > 1e-12]
            zero_frac = float(finite_center.size - nonzero.size) / float(finite_center.size)
            sample_vals = (
                nonzero
                if (c_min >= -1e-6 and zero_frac > 0.15 and nonzero.size >= 8)
                else finite_center
            )
            p2, p98 = np.percentile(sample_vals, [2.0, 98.0])
            if math.isfinite(float(p2)) and math.isfinite(float(p98)) and float(p98) > float(p2):
                auto_ww = max(float(p98) - float(p2), 1e-6)
                auto_wl = (float(p2) + float(p98)) * 0.5
                return (
                    ww if ww is not None else auto_ww,
                    wl if wl is not None else auto_wl,
                    "robust_center50_p2_p98",
                )
        vmin = float(np.nanmin(calibrated))
        vmax = float(np.nanmax(calibrated))
        if math.isfinite(vmin) and math.isfinite(vmax):
            auto_ww = max(vmax - vmin, 1.0)
            auto_wl = (vmin + vmax) * 0.5
            return (
                ww if ww is not None else auto_ww,
                wl if wl is not None else auto_wl,
                "minmax",
            )

    return (
        ww if ww is not None else 400.0,
        wl if wl is not None else 40.0,
        "fallback_default",
    )


def _apply_window_u8(calibrated: np.ndarray, ww: float, wl: float) -> np.ndarray:
    low = wl - ww * 0.5
    high = wl + ww * 0.5
    norm = np.clip((calibrated - low) / (high - low), 0.0, 1.0)
    return np.rint(norm * 255.0).astype(np.uint8)


def _plan_plane_geometry_and_crop(
    vol: dict[str, Any],
    *,
    plane: str,
    raw_slice_index: Any,
    raw_crop: Any,
    raw_center_lps: Any,
    raw_size_px: Any,
    raw_extent_mm: Any,
    rotate_deg: int,
    flip_h: bool,
    flip_v: bool,
    scale_factor: float,
    allow_missing_frame: bool,
    max_pixels: int,
    max_scale_factor: float,
) -> dict[str, Any]:
    if plane not in ("axial", "coronal", "sagittal"):
        raise ObservationError(
            "INVALID_ARGUMENT",
            f"Unsupported plane '{plane}'; expected axial, coronal, or sagittal.",
            details={"field": "plane"},
        )
    if rotate_deg not in (0, 90, 180, 270):
        raise ObservationError(
            "INVALID_ARGUMENT",
            f"rotateDeg must be one of 0, 90, 180, 270; received {rotate_deg}.",
            details={"field": "rotateDeg"},
        )
    if not _is_finite_num(scale_factor) or float(scale_factor) <= 0.0:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "scaleFactor must be a positive finite number.",
            details={"field": "scaleFactor"},
        )
    scale_f = float(scale_factor)
    if scale_f > max_scale_factor:
        raise ObservationError(
            "LIMIT_EXCEEDED",
            f"Requested scaleFactor {scale_f} exceeds maximum allowed scale factor {max_scale_factor}.",
            details={"scaleFactor": scale_f, "maxScaleFactor": max_scale_factor},
            suggestions=[f"Reduce scaleFactor to <= {max_scale_factor}."],
        )

    nx, ny, nz = vol["dims"]
    v2w: np.ndarray = vol["v2w"]
    w2v: np.ndarray = vol["w2v"]

    origin0 = v2w[:3, 3].copy()
    ex = v2w[:3, 0].copy()
    ey = v2w[:3, 1].copy()
    ez = v2w[:3, 2].copy()

    if plane == "axial":
        w0, h0, axis_dim = nx, ny, nz
        step_u0, step_v0, step_n = ex, ey, ez
    elif plane == "coronal":
        w0, h0, axis_dim = nx, nz, ny
        step_u0, step_v0, step_n = ex, ez, ey
    else:
        w0, h0, axis_dim = ny, nz, nx
        step_u0, step_v0, step_n = ey, ez, ex

    # Determine sliceIndex and requested native crop [req_u0, req_u1) x [req_v0, req_v1)
    if raw_center_lps is not None:
        if not isinstance(raw_center_lps, (list, tuple)) or len(raw_center_lps) != 3 or not all(_is_finite_num(v) for v in raw_center_lps):
            raise ObservationError(
                "INVALID_ARGUMENT",
                "centerLPS must be a 3-element vector of finite numbers.",
                details={"field": "centerLPS"},
            )
        c_lps = np.array([float(raw_center_lps[0]), float(raw_center_lps[1]), float(raw_center_lps[2]), 1.0], dtype=np.float64)
        c_vox = (w2v @ c_lps)[:3]
        if raw_slice_index is not None:
            if not _is_strict_int(raw_slice_index):
                raise ObservationError("INVALID_ARGUMENT", "sliceIndex must be an integer.")
            slice_index = int(raw_slice_index)
        else:
            if plane == "axial":
                slice_index = int(math.floor(float(c_vox[2]) + 0.5))
            elif plane == "coronal":
                slice_index = int(math.floor(float(c_vox[1]) + 0.5))
            else:
                slice_index = int(math.floor(float(c_vox[0]) + 0.5))

        if plane == "axial":
            cu, cv = float(c_vox[0]), float(c_vox[1])
        elif plane == "coronal":
            cu, cv = float(c_vox[0]), float(c_vox[2])
        else:
            cu, cv = float(c_vox[1]), float(c_vox[2])

        if raw_size_px is not None:
            w_req, h_req = int(raw_size_px[0]), int(raw_size_px[1])
        elif raw_extent_mm is not None:
            su_norm = float(np.linalg.norm(step_u0))
            sv_norm = float(np.linalg.norm(step_v0))
            w_req = max(1, int(round(float(raw_extent_mm[0]) / su_norm)))
            h_req = max(1, int(round(float(raw_extent_mm[1]) / sv_norm)))
        else:
            raise ObservationError(
                "INVALID_ARGUMENT",
                "centerLPS requires either sizePx or extentMm.",
            )
        if w_req < 1 or h_req < 1:
            raise ObservationError("INVALID_ARGUMENT", "Requested crop size must be positive.")
        req_u0 = int(math.floor(cu - w_req * 0.5 + 0.5))
        req_u1 = req_u0 + w_req
        req_v0 = int(math.floor(cv - h_req * 0.5 + 0.5))
        req_v1 = req_v0 + h_req
    else:
        if not _is_strict_int(raw_slice_index):
            raise ObservationError(
                "INVALID_ARGUMENT",
                "sliceIndex must be an integer.",
                details={"field": "sliceIndex"},
            )
        slice_index = int(raw_slice_index)
        if raw_crop is not None:
            if not isinstance(raw_crop, dict):
                raise ObservationError("INVALID_ARGUMENT", "crop must be an object.")
            ur = raw_crop.get("uRange")
            vr = raw_crop.get("vRange")
            if (
                not isinstance(ur, (list, tuple)) or len(ur) != 2
                or not isinstance(vr, (list, tuple)) or len(vr) != 2
                or not all(_is_strict_int(x) for x in (*ur, *vr))
            ):
                raise ObservationError(
                    "INVALID_ARGUMENT",
                    "crop.uRange and crop.vRange must be integer pairs [start, end].",
                )
            req_u0, req_u1 = int(ur[0]), int(ur[1])
            req_v0, req_v1 = int(vr[0]), int(vr[1])
            if req_u1 <= req_u0 or req_v1 <= req_v0:
                raise ObservationError(
                    "INVALID_ARGUMENT",
                    "crop ranges must satisfy u0 < u1 and v0 < v1.",
                )
        else:
            req_u0, req_u1 = 0, w0
            req_v0, req_v1 = 0, h0

    slice_in_bounds = 0 <= slice_index < axis_dim
    if not slice_in_bounds and not allow_missing_frame:
        raise ObservationError(
            "INVALID_ARGUMENT",
            f"Slice index {slice_index} is out of bounds for {plane} plane (valid range 0..{axis_dim - 1}).",
            details={
                "plane": plane,
                "sliceIndex": slice_index,
                "validRange": [0, axis_dim - 1],
            },
            suggestions=[
                f"Specify sliceIndex within [0, {axis_dim - 1}] or set allowMissingFrame=true to receive a missing-frame marker."
            ],
        )

    act_u0 = max(0, min(w0, req_u0))
    act_u1 = max(0, min(w0, req_u1))
    act_v0 = max(0, min(h0, req_v0))
    act_v1 = max(0, min(h0, req_v1))

    if slice_in_bounds:
        if act_u1 <= act_u0 or act_v1 <= act_v0:
            raise ObservationError(
                "INVALID_ARGUMENT",
                f"Requested crop uRange=[{req_u0}, {req_u1}), vRange=[{req_v0}, {req_v1}) does not intersect {plane} plane bounds [0..{w0}, 0..{h0}].",
                details={
                    "plane": plane,
                    "requestedURange": [req_u0, req_u1],
                    "requestedVRange": [req_v0, req_v1],
                    "planeDimensions": [w0, h0],
                },
            )
        crop_u0, crop_u1 = act_u0, act_u1
        crop_v0, crop_v1 = act_v0, act_v1
        missing_frame_flag = False
        clipped = (act_u0 != req_u0 or act_u1 != req_u1 or act_v0 != req_v0 or act_v1 != req_v1)
    else:
        # Missing frame with allowMissingFrame=true: preserve clamped or requested canvas size
        if act_u1 > act_u0 and act_v1 > act_v0:
            crop_u0, crop_u1 = act_u0, act_u1
            crop_v0, crop_v1 = act_v0, act_v1
        else:
            crop_u0, crop_u1 = req_u0, req_u1
            crop_v0, crop_v1 = req_v0, req_v1
        missing_frame_flag = True
        clipped = True

    w_crop = crop_u1 - crop_u0
    h_crop = crop_v1 - crop_v0

    # Pre-allocation pixel budget check BEFORE creating any image buffers
    w_rot, h_rot = (h_crop, w_crop) if rotate_deg in (90, 270) else (w_crop, h_crop)
    w_out = max(1, int(round(w_rot * scale_f)))
    h_out = max(1, int(round(h_rot * scale_f)))
    total_pixels = w_out * h_out
    if total_pixels > max_pixels:
        raise ObservationError(
            "LIMIT_EXCEEDED",
            f"Requested observation output ({w_out}x{h_out} = {total_pixels} pixels) exceeds maximum budget ({max_pixels} pixels).",
            details={
                "widthPx": w_out,
                "heightPx": h_out,
                "requestedPixels": total_pixels,
                "maxPixels": max_pixels,
            },
            suggestions=[
                "Reduce scaleFactor or crop to a smaller ROI so output pixels stay within budget."
            ],
        )

    def _bounds_dict(u_a: int, u_b: int, v_a: int, v_b: int, n_a: int, n_b: int) -> dict[str, list[int]]:
        if plane == "axial":
            return {"xRange": [u_a, u_b], "yRange": [v_a, v_b], "zRange": [n_a, n_b]}
        if plane == "coronal":
            return {"xRange": [u_a, u_b], "yRange": [n_a, n_b], "zRange": [v_a, v_b]}
        return {"xRange": [n_a, n_b], "yRange": [u_a, u_b], "zRange": [v_a, v_b]}

    requested_voxel_bounds = _bounds_dict(req_u0, req_u1, req_v0, req_v1, slice_index, slice_index + 1)
    if missing_frame_flag:
        actual_voxel_bounds = _bounds_dict(0, 0, 0, 0, slice_index, slice_index)
    else:
        actual_voxel_bounds = _bounds_dict(crop_u0, crop_u1, crop_v0, crop_v1, slice_index, slice_index + 1)

    origin_crop = origin0 + slice_index * step_n + crop_u0 * step_u0 + crop_v0 * step_v0

    return {
        "plane": plane,
        "sliceIndex": slice_index,
        "cropU0": crop_u0,
        "cropU1": crop_u1,
        "cropV0": crop_v0,
        "cropV1": crop_v1,
        "wCrop": w_crop,
        "hCrop": h_crop,
        "wOut": w_out,
        "hOut": h_out,
        "originCrop": origin_crop,
        "stepU0": step_u0.copy(),
        "stepV0": step_v0.copy(),
        "clipped": clipped,
        "missingFrameFlag": missing_frame_flag,
        "requestedVoxelBounds": requested_voxel_bounds,
        "actualVoxelBounds": actual_voxel_bounds,
        "rotateDeg": rotate_deg,
        "flipHorizontal": bool(flip_h),
        "flipVertical": bool(flip_v),
        "scaleFactor": scale_f,
    }


def _apply_display_transforms(
    image: np.ndarray,
    plan: dict[str, Any],
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Apply FlipH -> FlipV -> RotateCW -> Scale to raster image and exact LPS frame."""
    img = image
    origin: np.ndarray = plan["originCrop"].copy()
    step_u: np.ndarray = plan["stepU0"].copy()
    step_v: np.ndarray = plan["stepV0"].copy()
    w = int(plan["wCrop"])
    h = int(plan["hCrop"])

    if plan["flipHorizontal"]:
        img = img[:, ::-1]
        origin = origin + (w - 1) * step_u
        step_u = -step_u

    if plan["flipVertical"]:
        img = img[::-1, :]
        origin = origin + (h - 1) * step_v
        step_v = -step_v

    rot = int(plan["rotateDeg"])
    if rot == 90:
        img = np.rot90(img, k=-1, axes=(0, 1))
        origin = origin + (h - 1) * step_v
        step_u, step_v = -step_v, step_u
        w, h = h, w
    elif rot == 180:
        img = np.rot90(img, k=2, axes=(0, 1))
        origin = origin + (w - 1) * step_u + (h - 1) * step_v
        step_u = -step_u
        step_v = -step_v
    elif rot == 270:
        img = np.rot90(img, k=1, axes=(0, 1))
        origin = origin + (w - 1) * step_u
        step_u, step_v = step_v, -step_u
        w, h = h, w

    w_out = int(plan["wOut"])
    h_out = int(plan["hOut"])
    if w_out != w or h_out != h:
        s_u = float(w_out) / float(w)
        s_v = float(h_out) / float(h)
        u_idx = np.clip(
            np.floor((np.arange(w_out, dtype=np.float64) + 0.5) / s_u).astype(np.int64),
            0,
            w - 1,
        )
        v_idx = np.clip(
            np.floor((np.arange(h_out, dtype=np.float64) + 0.5) / s_v).astype(np.int64),
            0,
            h - 1,
        )
        img = np.ascontiguousarray(img[v_idx[:, None], u_idx[None, :]])
        origin = origin + (0.5 / s_u - 0.5) * step_u + (0.5 / s_v - 0.5) * step_v
        step_u = step_u / s_u
        step_v = step_v / s_v
    else:
        img = np.ascontiguousarray(img)

    return img, origin, step_u, step_v


def _apply_provider_downsample(
    image: np.ndarray,
    origin: np.ndarray,
    step_u: np.ndarray,
    step_v: np.ndarray,
    provider_scale: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, int, int, float]:
    """Simulate model-adapter/provider downsampling while preserving exact pixel-center LPS."""
    if not _is_finite_num(provider_scale) or float(provider_scale) <= 0.0 or float(provider_scale) > 1.0:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "providerDownsampleScale must be a finite number in (0, 1].",
            details={"field": "providerDownsampleScale"},
        )
    ps = float(provider_scale)
    h_ren = int(image.shape[0])
    w_ren = int(image.shape[1])
    if abs(ps - 1.0) <= 1e-9:
        return image, origin, step_u, step_v, w_ren, h_ren, 1.0

    w_deliv = max(1, int(round(w_ren * ps)))
    h_deliv = max(1, int(round(h_ren * ps)))
    s_u = float(w_deliv) / float(w_ren)
    s_v = float(h_deliv) / float(h_ren)
    u_idx = np.clip(
        np.floor((np.arange(w_deliv, dtype=np.float64) + 0.5) / s_u).astype(np.int64),
        0,
        w_ren - 1,
    )
    v_idx = np.clip(
        np.floor((np.arange(h_deliv, dtype=np.float64) + 0.5) / s_v).astype(np.int64),
        0,
        h_ren - 1,
    )
    deliv_img = np.ascontiguousarray(image[v_idx[:, None], u_idx[None, :]])
    origin_d = origin + (0.5 / s_u - 0.5) * step_u + (0.5 / s_v - 0.5) * step_v
    step_u_d = step_u / s_u
    step_v_d = step_v / s_v
    return deliv_img, origin_d, step_u_d, step_v_d, w_deliv, h_deliv, _norm_zero(min(s_u, s_v))


def _compute_volume_orientation_and_coverage(vol: dict[str, Any]) -> dict[str, Any]:
    nx, ny, nz = vol["dims"]
    v2w: np.ndarray = vol["v2w"]
    ex = v2w[:3, 0]
    ey = v2w[:3, 1]
    ez = v2w[:3, 2]
    sx = float(np.linalg.norm(ex))
    sy = float(np.linalg.norm(ey))
    sz = float(np.linalg.norm(ez))
    dirs = [ex / sx, ey / sy, ez / sz]
    pos_codes = ("L", "P", "S")
    neg_codes = ("R", "A", "I")
    code_chars: list[str] = []
    oblique = False
    for d in dirs:
        abs_d = np.abs(d)
        dom = int(np.argmax(abs_d))
        if float(abs_d[dom]) < 1.0 - 1e-3:
            oblique = True
        code_chars.append(pos_codes[dom] if float(d[dom]) >= 0.0 else neg_codes[dom])

    corners_ijk = np.array(
        [
            [ix, iy, iz, 1.0]
            for ix in (0, nx - 1)
            for iy in (0, ny - 1)
            for iz in (0, nz - 1)
        ],
        dtype=np.float64,
    )
    corners_lps = (corners_ijk @ v2w.T)[:, :3]
    min_lps = np.min(corners_lps, axis=0)
    max_lps = np.max(corners_lps, axis=0)
    extent_mm = max_lps - min_lps
    return {
        "dimensionsXYZ": [int(nx), int(ny), int(nz)],
        "spacingMm": [_norm_zero(sx), _norm_zero(sy), _norm_zero(sz)],
        "orientation": {
            "axisDirectionsLPS": [_vec3_out(dirs[0]), _vec3_out(dirs[1]), _vec3_out(dirs[2])],
            "anatomicalOrientationCode": "".join(code_chars),
            "oblique": oblique,
        },
        "physicalCoverageMinLPS": _vec3_out(min_lps),
        "physicalCoverageMaxLPS": _vec3_out(max_lps),
        "physicalExtentMm": _vec3_out(extent_mm),
    }


def _compute_segment_bounding_boxes(
    vol: dict[str, Any],
    raw_segments: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    v2w: np.ndarray = vol["v2w"]
    out: list[dict[str, Any]] = []
    for idx, seg in enumerate(raw_segments):
        if not isinstance(seg, dict):
            raise ObservationError("INVALID_ARGUMENT", f"segments[{idx}] must be an object.")
        seg_id = str(seg.get("segmentId") or "").strip()
        seg_num = int(seg.get("segmentNumber", idx + 1))
        seg_label = str(seg.get("label") or seg_id)
        try:
            info = validate_mask_checkpoint_manifest(seg["checkpointManifest"])
        except MaskCodecError as exc:
            raise ObservationError(exc.code, exc.message, details=exc.details) from exc

        voxel_count = int(seg["checkpointManifest"].get("voxelCount", 0))
        bbox = info.get("bbox")
        if info["empty"] or bbox is None:
            out.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": seg_label,
                    "voxelCount": voxel_count,
                    "bboxIjk": None,
                    "physicalMinLPS": None,
                    "physicalMaxLPS": None,
                    "centroidLPS": None,
                }
            )
            continue

        x0, x1, y0, y1, z0, z1 = [int(v) for v in bbox]
        corners_ijk = np.array(
            [
                [ix, iy, iz, 1.0]
                for ix in (x0, max(x0, x1 - 1))
                for iy in (y0, max(y0, y1 - 1))
                for iz in (z0, max(z0, z1 - 1))
            ],
            dtype=np.float64,
        )
        corners_lps = (corners_ijk @ v2w.T)[:, :3]
        min_lps = np.min(corners_lps, axis=0)
        max_lps = np.max(corners_lps, axis=0)
        center_ijk = np.array(
            [(x0 + x1 - 1) * 0.5, (y0 + y1 - 1) * 0.5, (z0 + z1 - 1) * 0.5, 1.0],
            dtype=np.float64,
        )
        centroid_lps = (v2w @ center_ijk)[:3]
        out.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "voxelCount": voxel_count,
                "bboxIjk": [x0, x1, y0, y1, z0, z1],
                "physicalMinLPS": _vec3_out(min_lps),
                "physicalMaxLPS": _vec3_out(max_lps),
                "centroidLPS": _vec3_out(centroid_lps),
            }
        )
    return out


def _stage_png_result(
    png_bytes: bytes,
    output_dir: pathlib.Path,
    plan: dict[str, Any],
    *,
    ww: float,
    wl: float,
    frame_id: str,
    prefix: str,
    rendered_w: int | None = None,
    rendered_h: int | None = None,
    delivered_w: int | None = None,
    delivered_h: int | None = None,
    downsample_factor: int = 1,
    provider_scale: float = 1.0,
    provider_ratio: float = 1.0,
    user_scale_factor: float | None = None,
) -> dict[str, Any]:
    sha256_hex = hashlib.sha256(png_bytes).hexdigest()
    file_name = f"{prefix}-{sha256_hex[:16]}.png"
    output_dir.mkdir(parents=True, exist_ok=True)
    _atomic_write_bytes(output_dir / file_name, png_bytes)
    rw = int(rendered_w if rendered_w is not None else plan["wOut"])
    rh = int(rendered_h if rendered_h is not None else plan["hOut"])
    dw = int(delivered_w if delivered_w is not None else rw)
    dh = int(delivered_h if delivered_h is not None else rh)
    raw_user_scale = float(user_scale_factor if user_scale_factor is not None else plan["scaleFactor"])
    effective_scale = float(plan["scaleFactor"])
    missing = bool(plan["missingFrameFlag"])
    is_downsampled = (
        downsample_factor > 1
        or effective_scale < 1.0 - 1e-9
        or provider_scale < 1.0 - 1e-9
        or provider_ratio < 1.0 - 1e-9
    )
    is_native = (
        not missing
        and downsample_factor == 1
        and abs(effective_scale - 1.0) <= 1e-9
        and abs(provider_scale - 1.0) <= 1e-9
        and dw == rw
        and dh == rh
    )
    suitable_write = (not missing) and (not is_downsampled)
    avb = plan["actualVoxelBounds"]
    x0, x1 = int(avb["xRange"][0]), int(avb["xRange"][1])
    y0, y1 = int(avb["yRange"][0]), int(avb["yRange"][1])
    z0, z1 = int(avb["zRange"][0]), int(avb["zRange"][1])
    crop_bounds_ijk = (
        [x0, x1, y0, y1, z0, z1]
        if (not missing and x1 > x0 and y1 > y0 and z1 > z0 and x0 >= 0 and y0 >= 0 and z0 >= 0)
        else None
    )
    out_dict: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "stagedPngFileName": file_name,
        "pngSha256": sha256_hex,
        "pngByteLength": len(png_bytes),
        "mediaType": "image/png",
        "widthPx": dw,
        "heightPx": dh,
        "renderedWidthPx": rw,
        "renderedHeightPx": rh,
        "deliveredWidthPx": dw,
        "deliveredHeightPx": dh,
        "providerDownsampleRatio": _norm_zero(provider_ratio),
        "providerDownsampleScale": _norm_zero(provider_scale),
        "downsampleFactor": int(downsample_factor),
        "isNativeResolution": is_native,
        "suitableForPreciseWrite": suitable_write,
        "cropBoundsPx": {
            "uRange": [int(plan["cropU0"]), int(plan["cropU1"])],
            "vRange": [int(plan["cropV0"]), int(plan["cropV1"])],
        },
        "pixelConvention": "zero-based pixel center",
        "plane": plan["plane"],
        "sliceIndex": int(plan["sliceIndex"]),
        "actualVoxelBounds": plan["actualVoxelBounds"],
        "requestedVoxelBounds": plan["requestedVoxelBounds"],
        "clipped": bool(plan["clipped"]),
        "missingFrameFlag": missing,
        "transformsApplied": {
            "rotateDeg": int(plan["rotateDeg"]),
            "flipHorizontal": bool(plan["flipHorizontal"]),
            "flipVertical": bool(plan["flipVertical"]),
            "flipX": bool(plan["flipHorizontal"]),
            "flipY": bool(plan["flipVertical"]),
            "scaleFactor": effective_scale,
            "zoom": raw_user_scale,
            "downsampleFactor": int(downsample_factor),
            "cropOriginPx": [int(plan["cropU0"]), int(plan["cropV0"])],
            "providerDownsampleScale": _norm_zero(provider_scale),
        },
        "windowWidth": float(ww),
        "windowLevel": float(wl),
        "frameId": frame_id,
    }
    if crop_bounds_ijk is not None:
        out_dict["cropBoundsIjk"] = crop_bounds_ijk
    return out_dict


def _extract_segment_mask_plane_crop(
    *,
    checkpoint_manifest: dict[str, Any],
    checkpoint_payload_path: str | None,
    allowed_input_root: str | pathlib.Path | None,
    plane: str,
    slice_index: int,
    crop_u0: int,
    crop_u1: int,
    crop_v0: int,
    crop_v1: int,
) -> np.ndarray:
    """Decode ONLY intersecting D05 Zstd chunks for a single 2D plane crop (uint8 {0, 1})."""
    w_crop = crop_u1 - crop_u0
    h_crop = crop_v1 - crop_v0
    mask_2d = np.zeros((h_crop, w_crop), dtype=np.uint8, order="C")

    try:
        info = validate_mask_checkpoint_manifest(checkpoint_manifest)
    except MaskCodecError as exc:
        raise ObservationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    if info["empty"] or info["bbox"] is None:
        return mask_2d

    bx0, bx1, by0, by1, bz0, bz1 = info["bbox"]

    # Map plane crop to 3D intersection [ix0, ix1) x [iy0, iy1) x [iz0, iz1)
    if plane == "axial":
        if not (bz0 <= slice_index < bz1):
            return mask_2d
        ix0, ix1 = max(crop_u0, bx0), min(crop_u1, bx1)
        iy0, iy1 = max(crop_v0, by0), min(crop_v1, by1)
        iz0, iz1 = slice_index, slice_index + 1
    elif plane == "coronal":
        if not (by0 <= slice_index < by1):
            return mask_2d
        ix0, ix1 = max(crop_u0, bx0), min(crop_u1, bx1)
        iy0, iy1 = slice_index, slice_index + 1
        iz0, iz1 = max(crop_v0, bz0), min(crop_v1, bz1)
    else:
        # sagittal
        if not (bx0 <= slice_index < bx1):
            return mask_2d
        ix0, ix1 = slice_index, slice_index + 1
        iy0, iy1 = max(crop_u0, by0), min(crop_u1, by1)
        iz0, iz1 = max(crop_v0, bz0), min(crop_v1, bz1)

    if ix0 >= ix1 or iy0 >= iy1 or iz0 >= iz1:
        return mask_2d

    if not checkpoint_payload_path:
        raise ObservationError(
            "CORRUPT_ASSET",
            "Non-empty mask checkpoint requires checkpointPayloadPath.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD_PATH"},
        )

    extra_roots = [("allowedInputRoot", allowed_input_root)] if allowed_input_root else None
    try:
        resolved_payload = _resolve_authorized_path(
            checkpoint_payload_path,
            allowed_root=None,
            label="checkpointPayloadPath",
            extra_roots=extra_roots,
        )
    except DicomDecodeError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    if not resolved_payload.exists() or not resolved_payload.is_file():
        raise ObservationError(
            "CORRUPT_ASSET",
            "Mask checkpoint payload asset is missing from storage.",
            details={"reason": "MISSING_CHECKPOINT_ASSET"},
        )

    lx: int = info["lx"]
    ly: int = info["ly"]
    row_stride: int = info["row_stride_bytes"]
    codec: str = info["codec"]
    zstd_decomp = zstd.ZstdDecompressor() if codec == "zstd" else None

    intersecting_chunks = [
        entry
        for entry in info["chunks"]
        if int(entry["globalZEnd"]) > iz0 and int(entry["globalZStart"]) < iz1
    ]

    try:
        with resolved_payload.open("rb") as fh:
            for entry in intersecting_chunks:
                raw_chunk = _read_and_verify_chunk_from_file(
                    fh,
                    entry,
                    codec=codec,
                    zstd_decompressor=zstd_decomp,
                )
                gz_s = int(entry["globalZStart"])
                gz_e = int(entry["globalZEnd"])
                chunk_depth = gz_e - gz_s
                packed_chunk = np.frombuffer(raw_chunk, dtype=np.uint8).reshape(
                    (chunk_depth, ly, row_stride)
                )
                unpacked_chunk = np.unpackbits(
                    packed_chunk,
                    axis=2,
                    count=lx,
                    bitorder="little",
                )

                z_start = max(iz0, gz_s)
                z_end = min(iz1, gz_e)
                if plane == "axial":
                    crop_plane = unpacked_chunk[slice_index - gz_s]
                    mask_2d[
                        iy0 - crop_v0 : iy1 - crop_v0,
                        ix0 - crop_u0 : ix1 - crop_u0,
                    ] = crop_plane[iy0 - by0 : iy1 - by0, ix0 - bx0 : ix1 - bx0]
                elif plane == "coronal":
                    local_y = slice_index - by0
                    for gz in range(z_start, z_end):
                        mask_2d[
                            gz - crop_v0,
                            ix0 - crop_u0 : ix1 - crop_u0,
                        ] = unpacked_chunk[gz - gz_s, local_y, ix0 - bx0 : ix1 - bx0]
                else:
                    # sagittal
                    local_x = slice_index - bx0
                    for gz in range(z_start, z_end):
                        mask_2d[
                            gz - crop_v0,
                            iy0 - crop_u0 : iy1 - crop_u0,
                        ] = unpacked_chunk[gz - gz_s, iy0 - by0 : iy1 - by0, local_x]
    except MaskCodecError as exc:
        raise ObservationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    return mask_2d


def _assert_volume_segmentation_grid_match(
    vol_grid: dict[str, Any],
    seg_grid: dict[str, Any],
    *,
    tolerance_mm: float = DEFAULT_GEOMETRY_TOLERANCE_MM,
) -> None:
    try:
        cmp = compare_grids(vol_grid, seg_grid, tolerance_mm=tolerance_mm)
    except GeometryValidationError as exc:
        raise ObservationError(
            exc.code,
            exc.message,
            details=exc.details,
        ) from exc

    # Note: volume dtype (int16/float32) legitimately differs from binary mask dtype (uint8).
    # Require identical patient frame, dimensionsXYZ, and voxelToWorld affine within tolerance.
    if (
        not cmp["sameFrame"]
        or not cmp["sameDimensions"]
        or float(cmp["maxAffineDiffMm"]) > tolerance_mm
    ):
        non_dtype_diffs = [d for d in cmp["differences"] if not d.startswith("dtype differs")]
        raise ObservationError(
            "SPATIAL_MISMATCH",
            "Segmentation grid does not match target volume grid for overlay: "
            + ("; ".join(non_dtype_diffs) if non_dtype_diffs else cmp["relation"]),
            details={
                "relation": cmp["relation"],
                "sameFrame": cmp["sameFrame"],
                "sameDimensions": cmp["sameDimensions"],
                "maxAffineDiffMm": cmp["maxAffineDiffMm"],
                "differences": non_dtype_diffs,
            },
            suggestions=[
                "Pair the segmentation with the exact volume revision on the same patient frame and regular grid."
            ],
        )


# --- Public Worker Operations ---

def _run_slice_or_crop(
    raw_payload: Any,
    *,
    op_name: str,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    allowed_in = raw_payload.get("allowedInputRoot")
    allowed_out = raw_payload.get("allowedOutputRoot")
    vol = _validate_volume_spec(raw_payload.get("volume"), allowed_input_root=allowed_in)
    output_dir = _resolve_output_dir(raw_payload.get("outputDir"), allowed_output_root=allowed_out)

    max_pixels = int(raw_payload.get("maxPixels") or DEFAULT_MAX_OBSERVATION_PIXELS)
    max_scale = float(raw_payload.get("maxScaleFactor") or DEFAULT_MAX_OBSERVATION_SCALE_FACTOR)
    raw_downsample = raw_payload.get("downsampleFactor", 1)
    if not _is_strict_int(raw_downsample) or int(raw_downsample) < 1 or int(raw_downsample) > 16:
        raise ObservationError("INVALID_ARGUMENT", "downsampleFactor must be an integer between 1 and 16.")
    downsample_factor = int(raw_downsample)
    raw_scale = float(raw_payload.get("scaleFactor", 1.0))
    effective_scale = raw_scale / float(downsample_factor)
    provider_scale = float(raw_payload.get("providerDownsampleScale", 1.0))

    plan = _plan_plane_geometry_and_crop(
        vol,
        plane=str(raw_payload.get("plane", "axial")),
        raw_slice_index=raw_payload.get("sliceIndex"),
        raw_crop=raw_payload.get("crop"),
        raw_center_lps=raw_payload.get("centerLPS"),
        raw_size_px=raw_payload.get("sizePx"),
        raw_extent_mm=raw_payload.get("extentMm"),
        rotate_deg=int(raw_payload.get("rotateDeg", 0)),
        flip_h=bool(raw_payload.get("flipHorizontal", False)),
        flip_v=bool(raw_payload.get("flipVertical", False)),
        scale_factor=effective_scale,
        allow_missing_frame=bool(raw_payload.get("allowMissingFrame", False)),
        max_pixels=max_pixels,
        max_scale_factor=max_scale,
    )

    if plan["missingFrameFlag"]:
        ww, wl, window_source = _resolve_window_level(
            None,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )
        gray_crop = np.zeros((plan["hCrop"], plan["wCrop"]), dtype=np.uint8)
    else:
        with _open_volume_view(vol) as vol_zyx:
            calibrated = _extract_calibrated_plane_crop(
                vol_zyx,
                vol,
                plan["plane"],
                plan["sliceIndex"],
                plan["cropU0"],
                plan["cropU1"],
                plan["cropV0"],
                plan["cropV1"],
            )
        ww, wl, window_source = _resolve_window_level(
            calibrated,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )
        gray_crop = _apply_window_u8(calibrated, ww, wl)

    rendered, origin_out, step_u_out, step_v_out = _apply_display_transforms(gray_crop, plan)
    rendered_w, rendered_h = int(rendered.shape[1]), int(rendered.shape[0])
    delivered, origin_out, step_u_out, step_v_out, deliv_w, deliv_h, provider_ratio = (
        _apply_provider_downsample(
            rendered,
            origin_out,
            step_u_out,
            step_v_out,
            provider_scale,
        )
    )
    png_bytes = encode_png_gray_u8(delivered)

    result = _stage_png_result(
        png_bytes,
        output_dir,
        plan,
        ww=ww,
        wl=wl,
        frame_id=vol["frameId"],
        prefix="crop" if op_name == "image.crop" else "slice",
        rendered_w=rendered_w,
        rendered_h=rendered_h,
        delivered_w=deliv_w,
        delivered_h=deliv_h,
        downsample_factor=downsample_factor,
        provider_scale=provider_scale,
        provider_ratio=provider_ratio,
        user_scale_factor=raw_scale,
    )
    result["originLPS"] = _vec3_out(origin_out)
    result["stepULPS"] = _vec3_out(step_u_out)
    result["stepVLPS"] = _vec3_out(step_v_out)
    result["intensityUnit"] = vol["unit"]
    result["windowSource"] = window_source
    if vol["modality"] is not None:
        result["modality"] = vol["modality"]

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] {op_name} plane={plan['plane']} index={plan['sliceIndex']} "
            f"size={deliv_w}x{deliv_h} clipped={plan['clipped']} missing={plan['missingFrameFlag']}"
        )
    return result


def run_image_slice_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    return _run_slice_or_crop(raw_payload, op_name="image.slice", emit_stderr=emit_stderr)


def run_image_crop_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    return _run_slice_or_crop(raw_payload, op_name="image.crop", emit_stderr=emit_stderr)


def run_image_sample_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Sample calibrated physical intensity (HU/unit) independent of display W/L."""
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    allowed_in = raw_payload.get("allowedInputRoot")
    vol = _validate_volume_spec(raw_payload.get("volume"), allowed_input_root=allowed_in)
    nx, ny, nz = vol["dims"]
    v2w: np.ndarray = vol["v2w"]
    w2v: np.ndarray = vol["w2v"]
    slopes: np.ndarray = vol["slopes"]
    intercepts: np.ndarray = vol["intercepts"]
    unit: str | None = vol["unit"]

    points_lps = raw_payload.get("pointsLPS") or []
    voxels_ijk = raw_payload.get("voxelsIjk") or []
    roi_ijk = raw_payload.get("roiIjk")

    if not isinstance(points_lps, list) or not isinstance(voxels_ijk, list):
        raise ObservationError("INVALID_ARGUMENT", "pointsLPS and voxelsIjk must be arrays.")
    if len(points_lps) == 0 and len(voxels_ijk) == 0 and roi_ijk is None:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "Specify at least one of pointsLPS, voxelsIjk, or roiIjk.",
        )

    max_points = int(raw_payload.get("maxSamplePoints") or DEFAULT_MAX_SAMPLE_POINTS)
    max_roi_voxels = int(raw_payload.get("maxRoiVoxels") or DEFAULT_MAX_SAMPLE_ROI_VOXELS)

    total_pts = len(points_lps) + len(voxels_ijk)
    if total_pts > max_points:
        raise ObservationError(
            "LIMIT_EXCEEDED",
            f"Requested {total_pts} sample points, exceeding maximum budget of {max_points}.",
            details={"requestedPoints": total_pts, "maxSamplePoints": max_points},
            suggestions=[f"Batch sample requests into <= {max_points} points per call."],
        )

    roi_tuple: tuple[int, int, int, int, int, int] | None = None
    if roi_ijk is not None:
        if (
            not isinstance(roi_ijk, (list, tuple))
            or len(roi_ijk) != 6
            or not all(_is_strict_int(v) for v in roi_ijk)
        ):
            raise ObservationError(
                "INVALID_ARGUMENT",
                "roiIjk must be a 6-integer tuple [x0, x1, y0, y1, z0, z1].",
            )
        rx0, rx1, ry0, ry1, rz0, rz1 = [int(v) for v in roi_ijk]
        if rx1 <= rx0 or ry1 <= ry0 or rz1 <= rz0:
            raise ObservationError(
                "INVALID_ARGUMENT",
                "roiIjk must satisfy x0 < x1, y0 < y1, and z0 < z1.",
            )
        req_roi_voxels = (rx1 - rx0) * (ry1 - ry0) * (rz1 - rz0)
        if req_roi_voxels > max_roi_voxels:
            raise ObservationError(
                "LIMIT_EXCEEDED",
                f"Requested roiIjk contains {req_roi_voxels} voxels, exceeding maximum budget of {max_roi_voxels}.",
                details={"requestedVoxels": req_roi_voxels, "maxRoiVoxels": max_roi_voxels},
                suggestions=[f"Shrink roiIjk to <= {max_roi_voxels} voxels."],
            )
        roi_tuple = (rx0, rx1, ry0, ry1, rz0, rz1)

    samples_out: list[dict[str, Any]] = []
    roi_stats_out: dict[str, Any] | None = None

    with _open_volume_view(vol) as vol_zyx:
        for pt in points_lps:
            if not isinstance(pt, (list, tuple)) or len(pt) != 3 or not all(_is_finite_num(v) for v in pt):
                raise ObservationError("INVALID_ARGUMENT", "Each pointsLPS entry must be 3 finite numbers.")
            p_lps = np.array([float(pt[0]), float(pt[1]), float(pt[2]), 1.0], dtype=np.float64)
            c_ijk = (w2v @ p_lps)[:3]
            ix = int(math.floor(float(c_ijk[0]) + 0.5))
            iy = int(math.floor(float(c_ijk[1]) + 0.5))
            iz = int(math.floor(float(c_ijk[2]) + 0.5))
            in_bounds = 0 <= ix < nx and 0 <= iy < ny and 0 <= iz < nz
            if in_bounds:
                raw_val = vol_zyx.read_voxel_raw(ix, iy, iz)
                sl = float(slopes[iz])
                ic = float(intercepts[iz])
                cal_val = _norm_zero(raw_val * sl + ic)
                raw_out: float | None = _norm_zero(raw_val)
                cal_out: float | None = cal_val
                sl_out: float | None = _norm_zero(sl)
                ic_out: float | None = _norm_zero(ic)
            else:
                raw_out = cal_out = sl_out = ic_out = None

            samples_out.append(
                {
                    "queryKind": "lps",
                    "worldLPS": _vec3_out(p_lps[:3]),
                    "voxelIjk": [ix, iy, iz],
                    "continuousVoxelIjk": _vec3_out(c_ijk),
                    "inBounds": in_bounds,
                    "rawValue": raw_out,
                    "calibratedValue": cal_out,
                    "hu": cal_out if unit == "HU" else None,
                    "rescaleSlope": sl_out,
                    "rescaleIntercept": ic_out,
                    "unit": unit,
                    "intensityUnit": unit,
                }
            )

        for vox in voxels_ijk:
            if not isinstance(vox, (list, tuple)) or len(vox) != 3 or not all(_is_finite_num(v) for v in vox):
                raise ObservationError("INVALID_ARGUMENT", "Each voxelsIjk entry must be 3 finite numbers.")
            c_ijk = np.array([float(vox[0]), float(vox[1]), float(vox[2]), 1.0], dtype=np.float64)
            p_lps = (v2w @ c_ijk)[:3]
            ix = int(math.floor(float(c_ijk[0]) + 0.5))
            iy = int(math.floor(float(c_ijk[1]) + 0.5))
            iz = int(math.floor(float(c_ijk[2]) + 0.5))
            in_bounds = 0 <= ix < nx and 0 <= iy < ny and 0 <= iz < nz
            if in_bounds:
                raw_val = vol_zyx.read_voxel_raw(ix, iy, iz)
                sl = float(slopes[iz])
                ic = float(intercepts[iz])
                cal_val = _norm_zero(raw_val * sl + ic)
                raw_out = _norm_zero(raw_val)
                cal_out = cal_val
                sl_out = _norm_zero(sl)
                ic_out = _norm_zero(ic)
            else:
                raw_out = cal_out = sl_out = ic_out = None

            samples_out.append(
                {
                    "queryKind": "voxel",
                    "worldLPS": _vec3_out(p_lps),
                    "voxelIjk": [ix, iy, iz],
                    "continuousVoxelIjk": _vec3_out(c_ijk[:3]),
                    "inBounds": in_bounds,
                    "rawValue": raw_out,
                    "calibratedValue": cal_out,
                    "hu": cal_out if unit == "HU" else None,
                    "rescaleSlope": sl_out,
                    "rescaleIntercept": ic_out,
                    "unit": unit,
                    "intensityUnit": unit,
                }
            )

        if roi_tuple is not None:
            rx0, rx1, ry0, ry1, rz0, rz1 = roi_tuple
            ax0, ax1 = max(0, min(nx, rx0)), max(0, min(nx, rx1))
            ay0, ay1 = max(0, min(ny, ry0)), max(0, min(ny, ry1))
            az0, az1 = max(0, min(nz, rz0)), max(0, min(nz, rz1))
            clipped = (ax0 != rx0 or ax1 != rx1 or ay0 != ry0 or ay1 != ry1 or az0 != rz0 or az1 != rz1)
            if ax1 > ax0 and ay1 > ay0 and az1 > az0:
                sub_raw = vol_zyx.read_roi_raw(ax0, ax1, ay0, ay1, az0, az1)
                sub_cal = sub_raw * slopes[az0:az1, None, None] + intercepts[az0:az1, None, None]
                count = int(sub_cal.size)
                roi_stats_out = {
                    "roiIjk": [rx0, rx1, ry0, ry1, rz0, rz1],
                    "actualVoxelBounds": {
                        "xRange": [ax0, ax1],
                        "yRange": [ay0, ay1],
                        "zRange": [az0, az1],
                    },
                    "clipped": clipped,
                    "count": count,
                    "min": _norm_zero(float(np.min(sub_cal))),
                    "max": _norm_zero(float(np.max(sub_cal))),
                    "mean": _norm_zero(float(np.mean(sub_cal))),
                    "std": _norm_zero(float(np.std(sub_cal, ddof=0))),
                    "unit": unit,
                    "intensityUnit": unit,
                }
            else:
                roi_stats_out = {
                    "roiIjk": [rx0, rx1, ry0, ry1, rz0, rz1],
                    "actualVoxelBounds": {
                        "xRange": [ax0, ax0],
                        "yRange": [ay0, ay0],
                        "zRange": [az0, az0],
                    },
                    "clipped": True,
                    "count": 0,
                    "min": None,
                    "max": None,
                    "mean": None,
                    "std": None,
                    "unit": unit,
                    "intensityUnit": unit,
                }

    out: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "frameId": vol["frameId"],
        "unit": unit,
        "intensityUnit": unit,
        "displayWindowLevelApplied": False,
        "samples": samples_out,
    }
    if vol["modality"] is not None:
        out["modality"] = vol["modality"]
    if roi_stats_out is not None:
        out["roiStats"] = roi_stats_out

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] image.sample points={len(samples_out)} hasRoi={roi_stats_out is not None}"
        )
    return out


def run_segmentation_overlay_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Render composite RGB PNG of volume + segmentation segments on any orthogonal plane."""
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    allowed_in = raw_payload.get("allowedInputRoot")
    allowed_out = raw_payload.get("allowedOutputRoot")
    vol = _validate_volume_spec(raw_payload.get("volume"), allowed_input_root=allowed_in)
    output_dir = _resolve_output_dir(raw_payload.get("outputDir"), allowed_output_root=allowed_out)

    try:
        seg_grid = validate_regular_grid(raw_payload.get("segmentationGrid"))
    except GeometryValidationError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    # Strictly enforce spatial grid & patient frame equality before rendering!
    _assert_volume_segmentation_grid_match(vol["grid"], seg_grid)

    raw_segments = raw_payload.get("segments")
    if not isinstance(raw_segments, list):
        raise ObservationError("INVALID_ARGUMENT", "segments must be an array.")

    opacity = float(raw_payload.get("opacity", 0.45))
    if not math.isfinite(opacity) or opacity < 0.0 or opacity > 1.0:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "opacity must be a finite number in [0, 1].",
            details={"field": "opacity"},
        )

    max_pixels = int(raw_payload.get("maxPixels") or DEFAULT_MAX_OBSERVATION_PIXELS)
    max_scale = float(raw_payload.get("maxScaleFactor") or DEFAULT_MAX_OBSERVATION_SCALE_FACTOR)
    raw_downsample = raw_payload.get("downsampleFactor", 1)
    if not _is_strict_int(raw_downsample) or int(raw_downsample) < 1 or int(raw_downsample) > 16:
        raise ObservationError("INVALID_ARGUMENT", "downsampleFactor must be an integer between 1 and 16.")
    downsample_factor = int(raw_downsample)
    raw_scale = float(raw_payload.get("scaleFactor", 1.0))
    effective_scale = raw_scale / float(downsample_factor)
    provider_scale = float(raw_payload.get("providerDownsampleScale", 1.0))

    plan = _plan_plane_geometry_and_crop(
        vol,
        plane=str(raw_payload.get("plane", "axial")),
        raw_slice_index=raw_payload.get("sliceIndex"),
        raw_crop=raw_payload.get("crop"),
        raw_center_lps=raw_payload.get("centerLPS"),
        raw_size_px=raw_payload.get("sizePx"),
        raw_extent_mm=raw_payload.get("extentMm"),
        rotate_deg=int(raw_payload.get("rotateDeg", 0)),
        flip_h=bool(raw_payload.get("flipHorizontal", False)),
        flip_v=bool(raw_payload.get("flipVertical", False)),
        scale_factor=effective_scale,
        allow_missing_frame=bool(raw_payload.get("allowMissingFrame", False)),
        max_pixels=max_pixels,
        max_scale_factor=max_scale,
    )

    h_crop = int(plan["hCrop"])
    w_crop = int(plan["wCrop"])

    if plan["missingFrameFlag"]:
        ww, wl, window_source = _resolve_window_level(
            None,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )
        gray_u8 = np.zeros((h_crop, w_crop), dtype=np.uint8)
    else:
        with _open_volume_view(vol) as vol_zyx:
            calibrated = _extract_calibrated_plane_crop(
                vol_zyx,
                vol,
                plan["plane"],
                plan["sliceIndex"],
                plan["cropU0"],
                plan["cropU1"],
                plan["cropV0"],
                plan["cropV1"],
            )
        ww, wl, window_source = _resolve_window_level(
            calibrated,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )
        gray_u8 = _apply_window_u8(calibrated, ww, wl)

    rgb_f = np.stack([gray_u8, gray_u8, gray_u8], axis=-1).astype(np.float64)
    active_count = np.zeros((h_crop, w_crop), dtype=np.uint16)

    visible_segments: list[dict[str, Any]] = []
    hit_counts_on_slice: dict[str, int] = {}

    for idx, seg in enumerate(raw_segments):
        if not isinstance(seg, dict):
            raise ObservationError("INVALID_ARGUMENT", f"segments[{idx}] must be an object.")
        seg_id = str(seg.get("segmentId") or "").strip()
        seg_num = int(seg.get("segmentNumber", idx + 1))
        seg_label = str(seg.get("label") or seg_id)
        raw_color = seg.get("colorRgb")
        if (
            isinstance(raw_color, (list, tuple))
            and len(raw_color) == 3
            and all(_is_strict_int(c) and 0 <= c <= 255 for c in raw_color)
        ):
            color_rgb = [int(raw_color[0]), int(raw_color[1]), int(raw_color[2])]
        else:
            pal = DEFAULT_SEGMENT_PALETTE[(seg_num - 1) % len(DEFAULT_SEGMENT_PALETTE)]
            color_rgb = [pal[0], pal[1], pal[2]]

        if plan["missingFrameFlag"]:
            hit_count = 0
        else:
            mask_2d = _extract_segment_mask_plane_crop(
                checkpoint_manifest=seg["checkpointManifest"],
                checkpoint_payload_path=seg.get("checkpointPayloadPath"),
                allowed_input_root=allowed_in,
                plane=plan["plane"],
                slice_index=plan["sliceIndex"],
                crop_u0=plan["cropU0"],
                crop_u1=plan["cropU1"],
                crop_v0=plan["cropV0"],
                crop_v1=plan["cropV1"],
            )
            mask_bool = mask_2d > 0
            hit_count = int(np.count_nonzero(mask_bool))
            if hit_count > 0:
                active_count[mask_bool] += 1
                color_arr = np.asarray(color_rgb, dtype=np.float64)
                rgb_f[mask_bool] = (1.0 - opacity) * rgb_f[mask_bool] + opacity * color_arr

        hit_counts_on_slice[seg_id] = hit_count
        visible_segments.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "colorRgb": color_rgb,
                "opacity": opacity,
                "hitPixelCount": hit_count,
            }
        )

    overlap_pixel_count = int(np.count_nonzero(active_count >= 2))
    rgb_u8 = np.clip(np.rint(rgb_f), 0.0, 255.0).astype(np.uint8)
    rendered_rgb, origin_out, step_u_out, step_v_out = _apply_display_transforms(rgb_u8, plan)
    rendered_w, rendered_h = int(rendered_rgb.shape[1]), int(rendered_rgb.shape[0])
    delivered_rgb, origin_out, step_u_out, step_v_out, deliv_w, deliv_h, provider_ratio = (
        _apply_provider_downsample(
            rendered_rgb,
            origin_out,
            step_u_out,
            step_v_out,
            provider_scale,
        )
    )
    png_bytes = encode_png_rgb_u8(delivered_rgb)

    result = _stage_png_result(
        png_bytes,
        output_dir,
        plan,
        ww=ww,
        wl=wl,
        frame_id=vol["frameId"],
        prefix="overlay",
        rendered_w=rendered_w,
        rendered_h=rendered_h,
        delivered_w=deliv_w,
        delivered_h=deliv_h,
        downsample_factor=downsample_factor,
        provider_scale=provider_scale,
        provider_ratio=provider_ratio,
        user_scale_factor=raw_scale,
    )
    result["originLPS"] = _vec3_out(origin_out)
    result["stepULPS"] = _vec3_out(step_u_out)
    result["stepVLPS"] = _vec3_out(step_v_out)
    result["intensityUnit"] = vol["unit"]
    result["windowSource"] = window_source
    if vol["modality"] is not None:
        result["modality"] = vol["modality"]
    result["visibleSegments"] = visible_segments
    result["hitCountsOnSlice"] = hit_counts_on_slice
    result["overlapPixelCount"] = overlap_pixel_count
    result["intensityUnit"] = vol["unit"]
    result["windowSource"] = window_source
    if vol["modality"] is not None:
        result["modality"] = vol["modality"]

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] segmentation.overlay plane={plan['plane']} index={plan['sliceIndex']} "
            f"segments={len(visible_segments)} overlapPixels={overlap_pixel_count}"
        )
    return result


def run_image_overview_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Produce deterministic multi-scale overview metadata and downsampled thumbnail (MS-40)."""
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    allowed_in = raw_payload.get("allowedInputRoot")
    allowed_out = raw_payload.get("allowedOutputRoot")
    vol = _validate_volume_spec(raw_payload.get("volume"), allowed_input_root=allowed_in)
    output_dir = _resolve_output_dir(raw_payload.get("outputDir"), allowed_output_root=allowed_out)

    plane = str(raw_payload.get("plane", "axial"))
    if plane not in ("axial", "coronal", "sagittal"):
        raise ObservationError("INVALID_ARGUMENT", f"Unsupported plane '{plane}'.")

    raw_segments = raw_payload.get("segments")
    seg_grid_raw = raw_payload.get("segmentationGrid")
    segment_bboxes: list[dict[str, Any]] = []
    if seg_grid_raw is not None:
        try:
            seg_grid = validate_regular_grid(seg_grid_raw)
        except GeometryValidationError as exc:
            raise ObservationError(exc.code, exc.message, details=exc.details) from exc
        _assert_volume_segmentation_grid_match(vol["grid"], seg_grid)
        if isinstance(raw_segments, list):
            segment_bboxes = _compute_segment_bounding_boxes(vol, raw_segments)

    nx, ny, nz = vol["dims"]
    if plane == "axial":
        w0, h0, axis_dim, axis_idx = nx, ny, nz, 2
    elif plane == "coronal":
        w0, h0, axis_dim, axis_idx = nx, nz, ny, 1
    else:
        w0, h0, axis_dim, axis_idx = ny, nz, nx, 0

    raw_ds = raw_payload.get("downsampleFactor")
    if raw_ds is not None:
        if not _is_strict_int(raw_ds) or int(raw_ds) < 1 or int(raw_ds) > 16:
            raise ObservationError("INVALID_ARGUMENT", "downsampleFactor must be an integer in 1..16.")
        downsample_factor = int(raw_ds)
    else:
        max_edge = max(w0, h0)
        if max_edge > DEFAULT_OVERVIEW_MAX_EDGE_PX:
            downsample_factor = min(16, int(math.ceil(float(max_edge) / float(DEFAULT_OVERVIEW_MAX_EDGE_PX))))
        else:
            downsample_factor = 2 if min(w0, h0) >= 4 else 1

    raw_stride = raw_payload.get("sliceStride")
    if raw_stride is not None:
        if not _is_strict_int(raw_stride) or int(raw_stride) < 1:
            raise ObservationError("INVALID_ARGUMENT", "sliceStride must be a positive integer.")
        slice_stride = int(raw_stride)
    else:
        slice_stride = max(1, axis_dim // 8)

    covered_slices = list(range(0, axis_dim, slice_stride))

    raw_rep_slice = raw_payload.get("representativeSliceIndex")
    if raw_rep_slice is not None:
        if not _is_strict_int(raw_rep_slice):
            raise ObservationError("INVALID_ARGUMENT", "representativeSliceIndex must be an integer.")
        rep_slice = int(raw_rep_slice)
        if not (0 <= rep_slice < axis_dim):
            raise ObservationError(
                "INVALID_ARGUMENT",
                f"representativeSliceIndex {rep_slice} is out of bounds for {plane} plane (0..{axis_dim - 1}).",
            )
    else:
        non_empty_ranges = [
            (b["bboxIjk"][axis_idx * 2], b["bboxIjk"][axis_idx * 2 + 1])
            for b in segment_bboxes
            if b["bboxIjk"] is not None
        ]
        if non_empty_ranges:
            lo = min(r[0] for r in non_empty_ranges)
            hi = max(r[1] for r in non_empty_ranges)
            rep_slice = max(0, min(axis_dim - 1, (lo + hi - 1) // 2))
        else:
            rep_slice = axis_dim // 2

    max_pixels = int(raw_payload.get("maxPixels") or DEFAULT_MAX_OBSERVATION_PIXELS)
    provider_scale = float(raw_payload.get("providerDownsampleScale", 1.0))
    opacity = float(raw_payload.get("opacity", 0.45))
    if not math.isfinite(opacity) or opacity < 0.0 or opacity > 1.0:
        raise ObservationError("INVALID_ARGUMENT", "opacity must be in [0, 1].")

    effective_scale = 1.0 / float(downsample_factor)
    plan = _plan_plane_geometry_and_crop(
        vol,
        plane=plane,
        raw_slice_index=rep_slice,
        raw_crop=None,
        raw_center_lps=None,
        raw_size_px=None,
        raw_extent_mm=None,
        rotate_deg=int(raw_payload.get("rotateDeg", 0)),
        flip_h=bool(raw_payload.get("flipHorizontal", False)),
        flip_v=bool(raw_payload.get("flipVertical", False)),
        scale_factor=effective_scale,
        allow_missing_frame=False,
        max_pixels=max_pixels,
        max_scale_factor=DEFAULT_MAX_OBSERVATION_SCALE_FACTOR,
    )

    with _open_volume_view(vol) as vol_zyx:
        calibrated = _extract_calibrated_plane_crop(
            vol_zyx,
            vol,
            plane,
            rep_slice,
            plan["cropU0"],
            plan["cropU1"],
            plan["cropV0"],
            plan["cropV1"],
        )
    ww, wl, _ = _resolve_window_level(
        calibrated,
        vol["unit"],
        raw_payload.get("windowWidth"),
        raw_payload.get("windowLevel"),
        display_window=vol["displayWindow"],
    )
    gray_u8 = _apply_window_u8(calibrated, ww, wl)

    if isinstance(raw_segments, list) and len(raw_segments) > 0:
        rgb_f = np.stack([gray_u8, gray_u8, gray_u8], axis=-1).astype(np.float64)
        for idx, seg in enumerate(raw_segments):
            seg_num = int(seg.get("segmentNumber", idx + 1))
            raw_color = seg.get("colorRgb")
            if (
                isinstance(raw_color, (list, tuple))
                and len(raw_color) == 3
                and all(_is_strict_int(c) and 0 <= c <= 255 for c in raw_color)
            ):
                color_rgb = [int(raw_color[0]), int(raw_color[1]), int(raw_color[2])]
            else:
                pal = DEFAULT_SEGMENT_PALETTE[(seg_num - 1) % len(DEFAULT_SEGMENT_PALETTE)]
                color_rgb = [pal[0], pal[1], pal[2]]
            mask_2d = _extract_segment_mask_plane_crop(
                checkpoint_manifest=seg["checkpointManifest"],
                checkpoint_payload_path=seg.get("checkpointPayloadPath"),
                allowed_input_root=allowed_in,
                plane=plane,
                slice_index=rep_slice,
                crop_u0=plan["cropU0"],
                crop_u1=plan["cropU1"],
                crop_v0=plan["cropV0"],
                crop_v1=plan["cropV1"],
            )
            mask_bool = mask_2d > 0
            if np.any(mask_bool):
                color_arr = np.asarray(color_rgb, dtype=np.float64)
                rgb_f[mask_bool] = (1.0 - opacity) * rgb_f[mask_bool] + opacity * color_arr
        base_img = np.clip(np.rint(rgb_f), 0.0, 255.0).astype(np.uint8)
        is_rgb = True
    else:
        base_img = gray_u8
        is_rgb = False

    rendered, origin_out, step_u_out, step_v_out = _apply_display_transforms(base_img, plan)
    rendered_w, rendered_h = int(rendered.shape[1]), int(rendered.shape[0])
    delivered, origin_out, step_u_out, step_v_out, deliv_w, deliv_h, provider_ratio = (
        _apply_provider_downsample(
            rendered,
            origin_out,
            step_u_out,
            step_v_out,
            provider_scale,
        )
    )
    png_bytes = encode_png_rgb_u8(delivered) if is_rgb else encode_png_gray_u8(delivered)
    sha256_hex = hashlib.sha256(png_bytes).hexdigest()
    file_name = f"overview-{sha256_hex[:16]}.png"
    output_dir.mkdir(parents=True, exist_ok=True)
    _atomic_write_bytes(output_dir / file_name, png_bytes)

    geom_meta = _compute_volume_orientation_and_coverage(vol)
    is_native = (
        downsample_factor == 1
        and abs(provider_scale - 1.0) <= 1e-9
        and deliv_w == rendered_w
        and deliv_h == rendered_h
    )

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] image.overview plane={plane} repSlice={rep_slice} "
            f"downsample={downsample_factor} stride={slice_stride} size={deliv_w}x{deliv_h}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "stagedPngFileName": file_name,
        "pngSha256": sha256_hex,
        "pngByteLength": len(png_bytes),
        "mediaType": "image/png",
        "frameId": vol["frameId"],
        "dimensionsXYZ": geom_meta["dimensionsXYZ"],
        "spacingMm": geom_meta["spacingMm"],
        "orientation": geom_meta["orientation"],
        "physicalCoverageMinLPS": geom_meta["physicalCoverageMinLPS"],
        "physicalCoverageMaxLPS": geom_meta["physicalCoverageMaxLPS"],
        "physicalExtentMm": geom_meta["physicalExtentMm"],
        "plane": plane,
        "representativeSliceIndex": rep_slice,
        "downsampleFactor": downsample_factor,
        "sliceStride": slice_stride,
        "coveredSliceIndices": covered_slices,
        "totalSlicesAlongPlane": int(axis_dim),
        "segmentBoundingBoxes": segment_bboxes,
        "renderedWidthPx": rendered_w,
        "renderedHeightPx": rendered_h,
        "widthPx": deliv_w,
        "heightPx": deliv_h,
        "deliveredWidthPx": deliv_w,
        "deliveredHeightPx": deliv_h,
        "providerDownsampleRatio": _norm_zero(provider_ratio),
        "providerDownsampleScale": _norm_zero(provider_scale),
        "pixelConvention": "zero-based pixel center",
        "originLPS": _vec3_out(origin_out),
        "stepULPS": _vec3_out(step_u_out),
        "stepVLPS": _vec3_out(step_v_out),
        "transformsApplied": {
            "rotateDeg": int(plan["rotateDeg"]),
            "flipHorizontal": bool(plan["flipHorizontal"]),
            "flipVertical": bool(plan["flipVertical"]),
            "flipX": bool(plan["flipHorizontal"]),
            "flipY": bool(plan["flipVertical"]),
            "scaleFactor": effective_scale,
            "zoom": effective_scale,
            "downsampleFactor": downsample_factor,
            "cropOriginPx": [0, 0],
            "providerDownsampleScale": _norm_zero(provider_scale),
        },
        "windowWidth": float(ww),
        "windowLevel": float(wl),
        "isNativeResolution": is_native,
        "suitableForPreciseWrite": False,
    }


def run_image_montage_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Render an ordered multi-slice montage PNG with exact per-tile LPS mapping (MS-40)."""
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise ObservationError(exc.code, exc.message, details=exc.details) from exc

    allowed_in = raw_payload.get("allowedInputRoot")
    allowed_out = raw_payload.get("allowedOutputRoot")
    vol = _validate_volume_spec(raw_payload.get("volume"), allowed_input_root=allowed_in)
    output_dir = _resolve_output_dir(raw_payload.get("outputDir"), allowed_output_root=allowed_out)

    plane = str(raw_payload.get("plane", "axial"))
    if plane not in ("axial", "coronal", "sagittal"):
        raise ObservationError("INVALID_ARGUMENT", f"Unsupported plane '{plane}'.")

    raw_slice_indices = raw_payload.get("sliceIndices")
    if (
        not isinstance(raw_slice_indices, list)
        or len(raw_slice_indices) == 0
        or len(raw_slice_indices) > DEFAULT_MAX_MONTAGE_TILES
        or not all(_is_strict_int(v) for v in raw_slice_indices)
    ):
        raise ObservationError(
            "INVALID_ARGUMENT",
            f"sliceIndices must be a non-empty list of integers (max {DEFAULT_MAX_MONTAGE_TILES}).",
        )
    slice_indices = [int(v) for v in raw_slice_indices]
    tile_count = len(slice_indices)

    raw_stride = raw_payload.get("stride")
    stride_out: int | None = int(raw_stride) if _is_strict_int(raw_stride) and int(raw_stride) >= 1 else None

    raw_cols = raw_payload.get("columns")
    raw_rows = raw_payload.get("rows")
    if raw_cols is not None:
        if not _is_strict_int(raw_cols) or int(raw_cols) < 1:
            raise ObservationError("INVALID_ARGUMENT", "columns must be a positive integer.")
        columns = int(raw_cols)
    else:
        columns = int(math.ceil(math.sqrt(tile_count)))

    if raw_rows is not None:
        if not _is_strict_int(raw_rows) or int(raw_rows) < 1:
            raise ObservationError("INVALID_ARGUMENT", "rows must be a positive integer.")
        rows = int(raw_rows)
    else:
        rows = int(math.ceil(float(tile_count) / float(columns)))

    if columns * rows < tile_count:
        raise ObservationError(
            "INVALID_ARGUMENT",
            f"Montage grid {columns}x{rows} cannot hold {tile_count} tiles.",
        )

    gutter_px = int(raw_payload.get("gutterPx", 0))
    if gutter_px < 0 or gutter_px > 32:
        raise ObservationError("INVALID_ARGUMENT", "gutterPx must be in 0..32.")

    raw_segments = raw_payload.get("segments")
    seg_grid_raw = raw_payload.get("segmentationGrid")
    has_seg = False
    if seg_grid_raw is not None:
        try:
            seg_grid = validate_regular_grid(seg_grid_raw)
        except GeometryValidationError as exc:
            raise ObservationError(exc.code, exc.message, details=exc.details) from exc
        _assert_volume_segmentation_grid_match(vol["grid"], seg_grid)
        if not isinstance(raw_segments, list):
            raise ObservationError("INVALID_ARGUMENT", "segments must be an array when segmentationGrid is supplied.")
        has_seg = True

    opacity = float(raw_payload.get("opacity", 0.45))
    if not math.isfinite(opacity) or opacity < 0.0 or opacity > 1.0:
        raise ObservationError("INVALID_ARGUMENT", "opacity must be in [0, 1].")

    raw_downsample = raw_payload.get("downsampleFactor", 1)
    if not _is_strict_int(raw_downsample) or int(raw_downsample) < 1 or int(raw_downsample) > 16:
        raise ObservationError("INVALID_ARGUMENT", "downsampleFactor must be an integer in 1..16.")
    downsample_factor = int(raw_downsample)
    raw_scale = float(raw_payload.get("scaleFactor", 1.0))
    effective_scale = raw_scale / float(downsample_factor)
    provider_scale = float(raw_payload.get("providerDownsampleScale", 1.0))
    allow_missing_frames = bool(raw_payload.get("allowMissingFrames", True))
    rotate_deg = int(raw_payload.get("rotateDeg", 0))
    flip_h = bool(raw_payload.get("flipHorizontal", False))
    flip_v = bool(raw_payload.get("flipVertical", False))
    max_pixels = int(raw_payload.get("maxPixels") or DEFAULT_MAX_OBSERVATION_PIXELS)
    max_scale = float(raw_payload.get("maxScaleFactor") or DEFAULT_MAX_OBSERVATION_SCALE_FACTOR)

    tile_plans: list[dict[str, Any]] = []
    for s_idx in slice_indices:
        tile_plans.append(
            _plan_plane_geometry_and_crop(
                vol,
                plane=plane,
                raw_slice_index=s_idx,
                raw_crop=raw_payload.get("crop"),
                raw_center_lps=raw_payload.get("centerLPS"),
                raw_size_px=raw_payload.get("sizePx"),
                raw_extent_mm=raw_payload.get("extentMm"),
                rotate_deg=rotate_deg,
                flip_h=flip_h,
                flip_v=flip_v,
                scale_factor=effective_scale,
                allow_missing_frame=allow_missing_frames,
                max_pixels=max_pixels,
                max_scale_factor=max_scale,
            )
        )

    tile_w = int(tile_plans[0]["wOut"])
    tile_h = int(tile_plans[0]["hOut"])
    w_ren = columns * tile_w + (columns - 1) * gutter_px
    h_ren = rows * tile_h + (rows - 1) * gutter_px
    total_ren_pixels = w_ren * h_ren
    if total_ren_pixels > max_pixels:
        raise ObservationError(
            "LIMIT_EXCEEDED",
            f"Requested montage ({w_ren}x{h_ren} = {total_ren_pixels} pixels) exceeds maximum budget ({max_pixels} pixels).",
            details={
                "widthPx": w_ren,
                "heightPx": h_ren,
                "requestedPixels": total_ren_pixels,
                "maxPixels": max_pixels,
            },
            suggestions=[
                "Reduce tile count, increase downsampleFactor, or narrow crop bounds so montage stays within pixel budget."
            ],
        )

    first_valid_plan = next((p for p in tile_plans if not p["missingFrameFlag"]), None)
    if (
        _is_finite_num(raw_payload.get("windowWidth"))
        and _is_finite_num(raw_payload.get("windowLevel"))
    ):
        ww, wl, _ = _resolve_window_level(
            None,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )
    elif first_valid_plan is not None:
        with _open_volume_view(vol) as vol_zyx:
            sample_cal = _extract_calibrated_plane_crop(
                vol_zyx,
                vol,
                plane,
                first_valid_plan["sliceIndex"],
                first_valid_plan["cropU0"],
                first_valid_plan["cropU1"],
                first_valid_plan["cropV0"],
                first_valid_plan["cropV1"],
            )
        ww, wl, _ = _resolve_window_level(
            sample_cal,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )
    else:
        ww, wl, _ = _resolve_window_level(
            None,
            vol["unit"],
            raw_payload.get("windowWidth"),
            raw_payload.get("windowLevel"),
            display_window=vol["displayWindow"],
        )

    if has_seg:
        canvas = np.zeros((h_ren, w_ren, 3), dtype=np.uint8)
    else:
        canvas = np.zeros((h_ren, w_ren), dtype=np.uint8)

    seg_specs: list[dict[str, Any]] = []
    if has_seg and isinstance(raw_segments, list):
        for idx, seg in enumerate(raw_segments):
            seg_id = str(seg.get("segmentId") or "").strip()
            seg_num = int(seg.get("segmentNumber", idx + 1))
            seg_label = str(seg.get("label") or seg_id)
            raw_color = seg.get("colorRgb")
            if (
                isinstance(raw_color, (list, tuple))
                and len(raw_color) == 3
                and all(_is_strict_int(c) and 0 <= c <= 255 for c in raw_color)
            ):
                color_rgb = [int(raw_color[0]), int(raw_color[1]), int(raw_color[2])]
            else:
                pal = DEFAULT_SEGMENT_PALETTE[(seg_num - 1) % len(DEFAULT_SEGMENT_PALETTE)]
                color_rgb = [pal[0], pal[1], pal[2]]
            seg_specs.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": seg_label,
                    "colorRgb": color_rgb,
                    "checkpointManifest": seg["checkpointManifest"],
                    "checkpointPayloadPath": seg.get("checkpointPayloadPath"),
                    "hitTotal": 0,
                }
            )

    rendered_tiles_meta: list[dict[str, Any]] = []
    valid_count = 0
    missing_count = 0

    with _open_volume_view(vol) as vol_zyx:
        for tile_idx, plan in enumerate(tile_plans):
            row = tile_idx // columns
            col = tile_idx % columns
            x_ren = col * (tile_w + gutter_px)
            y_ren = row * (tile_h + gutter_px)
            missing = bool(plan["missingFrameFlag"])

            if missing:
                missing_count += 1
                blank_shape = (plan["hCrop"], plan["wCrop"], 3) if has_seg else (plan["hCrop"], plan["wCrop"])
                blank = np.zeros(blank_shape, dtype=np.uint8)
                rendered_tile, origin_t, step_u_t, step_v_t = _apply_display_transforms(blank, plan)
                canvas[y_ren : y_ren + tile_h, x_ren : x_ren + tile_w] = 0
            else:
                valid_count += 1
                calibrated = _extract_calibrated_plane_crop(
                    vol_zyx,
                    vol,
                    plane,
                    plan["sliceIndex"],
                    plan["cropU0"],
                    plan["cropU1"],
                    plan["cropV0"],
                    plan["cropV1"],
                )
                gray_u8 = _apply_window_u8(calibrated, ww, wl)
                if has_seg:
                    rgb_f = np.stack([gray_u8, gray_u8, gray_u8], axis=-1).astype(np.float64)
                    for sp in seg_specs:
                        mask_2d = _extract_segment_mask_plane_crop(
                            checkpoint_manifest=sp["checkpointManifest"],
                            checkpoint_payload_path=sp["checkpointPayloadPath"],
                            allowed_input_root=allowed_in,
                            plane=plane,
                            slice_index=plan["sliceIndex"],
                            crop_u0=plan["cropU0"],
                            crop_u1=plan["cropU1"],
                            crop_v0=plan["cropV0"],
                            crop_v1=plan["cropV1"],
                        )
                        mask_bool = mask_2d > 0
                        hits = int(np.count_nonzero(mask_bool))
                        if hits > 0:
                            sp["hitTotal"] += hits
                            color_arr = np.asarray(sp["colorRgb"], dtype=np.float64)
                            rgb_f[mask_bool] = (1.0 - opacity) * rgb_f[mask_bool] + opacity * color_arr
                    tile_img = np.clip(np.rint(rgb_f), 0.0, 255.0).astype(np.uint8)
                else:
                    tile_img = gray_u8

                rendered_tile, origin_t, step_u_t, step_v_t = _apply_display_transforms(tile_img, plan)
                canvas[y_ren : y_ren + tile_h, x_ren : x_ren + tile_w] = rendered_tile

            rendered_tiles_meta.append(
                {
                    "tileIndex": tile_idx,
                    "row": row,
                    "col": col,
                    "xRen": x_ren,
                    "yRen": y_ren,
                    "wRen": tile_w,
                    "hRen": tile_h,
                    "plan": plan,
                    "missing": missing,
                    "originRen": origin_t,
                    "stepURen": step_u_t,
                    "stepVRen": step_v_t,
                }
            )

    if not _is_finite_num(provider_scale) or provider_scale <= 0.0 or provider_scale > 1.0:
        raise ObservationError(
            "INVALID_ARGUMENT",
            "providerDownsampleScale must be in (0, 1].",
            details={"field": "providerDownsampleScale"},
        )

    if abs(provider_scale - 1.0) > 1e-9:
        w_deliv = max(1, int(round(w_ren * provider_scale)))
        h_deliv = max(1, int(round(h_ren * provider_scale)))
        s_u = float(w_deliv) / float(w_ren)
        s_v = float(h_deliv) / float(h_ren)
        u_idx = np.clip(
            np.floor((np.arange(w_deliv, dtype=np.float64) + 0.5) / s_u).astype(np.int64),
            0,
            w_ren - 1,
        )
        v_idx = np.clip(
            np.floor((np.arange(h_deliv, dtype=np.float64) + 0.5) / s_v).astype(np.int64),
            0,
            h_ren - 1,
        )
        delivered_canvas = np.ascontiguousarray(canvas[v_idx[:, None], u_idx[None, :]])
        provider_ratio = _norm_zero(min(s_u, s_v))
    else:
        w_deliv, h_deliv = w_ren, h_ren
        s_u, s_v = 1.0, 1.0
        delivered_canvas = np.ascontiguousarray(canvas)
        provider_ratio = 1.0

    is_downsampled_global = (
        downsample_factor > 1
        or effective_scale < 1.0 - 1e-9
        or provider_scale < 1.0 - 1e-9
        or provider_ratio < 1.0 - 1e-9
    )
    is_native_global = (
        missing_count == 0
        and downsample_factor == 1
        and abs(effective_scale - 1.0) <= 1e-9
        and abs(provider_scale - 1.0) <= 1e-9
    )

    tiles_out: list[dict[str, Any]] = []
    for tm in rendered_tiles_meta:
        x_ren = int(tm["xRen"])
        y_ren = int(tm["yRen"])
        tw_ren = int(tm["wRen"])
        th_ren = int(tm["hRen"])
        if abs(provider_scale - 1.0) > 1e-9:
            x_d = int(round(x_ren * s_u))
            y_d = int(round(y_ren * s_v))
            w_d = max(1, int(round((x_ren + tw_ren) * s_u)) - x_d)
            h_d = max(1, int(round((y_ren + th_ren) * s_v)) - y_d)
            offset_u = (x_d + 0.5) / s_u - 0.5 - x_ren
            offset_v = (y_d + 0.5) / s_v - 0.5 - y_ren
            origin_d = tm["originRen"] + offset_u * tm["stepURen"] + offset_v * tm["stepVRen"]
            step_u_d = tm["stepURen"] / s_u
            step_v_d = tm["stepVRen"] / s_v
        else:
            x_d, y_d, w_d, h_d = x_ren, y_ren, tw_ren, th_ren
            origin_d = tm["originRen"]
            step_u_d = tm["stepURen"]
            step_v_d = tm["stepVRen"]

        plan = tm["plan"]
        missing = bool(tm["missing"])
        tile_native = (
            not missing
            and downsample_factor == 1
            and abs(effective_scale - 1.0) <= 1e-9
            and abs(provider_scale - 1.0) <= 1e-9
        )
        tile_suitable_write = (not missing) and (not is_downsampled_global)
        tiles_out.append(
            {
                "tileIndex": int(tm["tileIndex"]),
                "row": int(tm["row"]),
                "col": int(tm["col"]),
                "pixelRect": {"x": x_d, "y": y_d, "width": w_d, "height": h_d},
                "renderedPixelRect": {"x": x_ren, "y": y_ren, "width": tw_ren, "height": th_ren},
                "plane": plane,
                "sliceIndex": int(plan["sliceIndex"]),
                "missingFrame": missing,
                "clipped": bool(plan["clipped"]),
                "actualVoxelBounds": plan["actualVoxelBounds"],
                "requestedVoxelBounds": plan["requestedVoxelBounds"],
                "pixelConvention": "zero-based pixel center",
                "originLPS": _vec3_out(origin_d),
                "stepULPS": _vec3_out(step_u_d),
                "stepVLPS": _vec3_out(step_v_d),
                "transformApplied": {
                    "flipHorizontal": flip_h,
                    "flipVertical": flip_v,
                    "flipX": flip_h,
                    "flipY": flip_v,
                    "rotateDeg": rotate_deg,
                    "zoom": raw_scale,
                    "scaleFactor": effective_scale,
                    "downsampleFactor": downsample_factor,
                    "cropOriginPx": [int(plan["cropU0"]), int(plan["cropV0"])],
                    "providerDownsampleScale": _norm_zero(provider_scale),
                },
                "suitableForPreciseWrite": tile_suitable_write,
                "isNativeResolution": tile_native,
            }
        )

    png_bytes = encode_png_rgb_u8(delivered_canvas) if has_seg else encode_png_gray_u8(delivered_canvas)
    sha256_hex = hashlib.sha256(png_bytes).hexdigest()
    file_name = f"montage-{sha256_hex[:16]}.png"
    output_dir.mkdir(parents=True, exist_ok=True)
    _atomic_write_bytes(output_dir / file_name, png_bytes)

    out: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "stagedPngFileName": file_name,
        "pngSha256": sha256_hex,
        "pngByteLength": len(png_bytes),
        "mediaType": "image/png",
        "plane": plane,
        "columns": columns,
        "rows": rows,
        "gutterPx": gutter_px,
        "tileCount": tile_count,
        "validTileCount": valid_count,
        "missingFrameCount": missing_count,
        "sliceIndices": slice_indices,
        "stride": stride_out,
        "renderedWidthPx": w_ren,
        "renderedHeightPx": h_ren,
        "widthPx": w_deliv,
        "heightPx": h_deliv,
        "deliveredWidthPx": w_deliv,
        "deliveredHeightPx": h_deliv,
        "providerDownsampleRatio": _norm_zero(provider_ratio),
        "providerDownsampleScale": _norm_zero(provider_scale),
        "downsampleFactor": downsample_factor,
        "windowWidth": float(ww),
        "windowLevel": float(wl),
        "frameId": vol["frameId"],
        "suitableForPreciseWrite": (missing_count == 0) and (not is_downsampled_global),
        "isNativeResolution": is_native_global,
        "tiles": tiles_out,
    }
    if has_seg:
        out["visibleSegments"] = [
            {
                "segmentId": sp["segmentId"],
                "segmentNumber": sp["segmentNumber"],
                "label": sp["label"],
                "colorRgb": sp["colorRgb"],
                "opacity": opacity,
                "hitPixelCount": int(sp["hitTotal"]),
            }
            for sp in seg_specs
        ]

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] image.montage plane={plane} tiles={tile_count} "
            f"missing={missing_count} size={w_deliv}x{h_deliv}"
        )
    return out
