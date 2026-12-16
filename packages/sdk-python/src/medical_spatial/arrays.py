"""Optional NumPy local ROI array exchange for Medical Spatial Core (MS-59 / PY-01.b).

CRITICAL DESIGN INVARIANT:
- This module NEVER imports `numpy` (nor `vtk`, `SimpleITK`, `scipy`) at import time.
- Base installs (`pip install medical-spatial`) remain 100% NumPy-free.
- NumPy is loaded lazily ONLY when an explicit array helper is invoked.
- If NumPy is not installed, `require_numpy()` raises `OptionalDependencyError`
  with code `"OPTIONAL_DEPENDENCY_MISSING"` and actionable install instructions.
- Mask & volume arrays use NumPy `ZYX` C-order (`shape == (dz, dy, dx)`), matching
  Core's `x-fastest` storage order, while `voxelToWorld` 4x4 affines always take
  `(x, y, z)` voxel center coordinates and map them to patient LPS millimeters.
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .contracts import (
    ArtifactRef,
    compute_roi_grid,
    validate_regular_grid,
    validate_roi_ijk,
    voxel_xyz_to_world_lps,
)
from .exceptions import OptionalDependencyError, ValidationError

_VOLUME_DTYPE_SPEC: dict[str, str] = {
    "int16": "<i2",
    "uint16": "<u2",
    "float32": "<f4",
    "uint8": "<u1",
}


def has_numpy() -> bool:
    """Return True if `numpy` is importable in the current environment without importing it."""
    return importlib.util.find_spec("numpy") is not None


def require_numpy(feature: str = "NumPy array exchange") -> Any:
    """Lazily import and return `numpy`, or raise a structured `OptionalDependencyError`."""
    try:
        import numpy as np  # noqa: PLC0415
    except ModuleNotFoundError as exc:
        raise OptionalDependencyError(
            f'{feature} requires the optional NumPy dependency (`pip install "medical-spatial[numpy]"`).',
            code="OPTIONAL_DEPENDENCY_MISSING",
            retryable=False,
            details={
                "package": "numpy",
                "extra": "numpy",
                "feature": feature,
            },
            suggestions=[
                'Install optional NumPy support via `pip install "medical-spatial[numpy]"` or `uv pip install "medical-spatial[numpy]"`.',
            ],
        ) from exc
    return np


def validate_binary_mask_array(
    array: Any,
    *,
    expected_dimensions_xyz: Sequence[int] | None = None,
    operation_id: str | None = None,
) -> Any:
    """
    Validate a caller-supplied 3D binary mask NumPy array in ZYX C-order.

    Enforces:
    - `isinstance(array, numpy.ndarray)`
    - `array.ndim == 3`
    - `array.dtype == numpy.uint8` (rejects float32, int16, bool, etc.)
    - Strict binary values `{0, 1}` (rejects 2, 255, etc.)
    - When `expected_dimensions_xyz = (dx, dy, dz)` is supplied, verifies exact
      `array.shape == (dz, dy, dx)` and explicitly detects `(dx, dy, dz)` axis transposition.
    """
    np = require_numpy("Binary mask array validation")

    if not isinstance(array, np.ndarray):
        raise ValidationError(
            f"Mask array must be a 3D numpy.ndarray of dtype uint8, received {type(array).__name__}.",
            code="INVALID_ARGUMENT",
            http_status=400,
            details={
                "reason": "INVALID_MASK_TYPE",
                "receivedType": type(array).__name__,
            },
            operation_id=operation_id,
        )

    if array.ndim != 3:
        raise ValidationError(
            f"Mask array must be 3-dimensional with ZYX shape (dz, dy, dx), received {array.ndim}D shape {list(array.shape)}.",
            code="INVALID_ARGUMENT",
            http_status=400,
            details={
                "reason": "INVALID_MASK_NDIM",
                "receivedNdim": int(array.ndim),
                "receivedShape": [int(v) for v in array.shape],
            },
            operation_id=operation_id,
        )

    if array.dtype != np.dtype(np.uint8):
        raise ValidationError(
            f"Binary mask array must have dtype uint8 with values in {{0, 1}}, received dtype '{array.dtype}'.",
            code="INVALID_ARGUMENT",
            http_status=400,
            details={
                "reason": "INVALID_MASK_DTYPE",
                "expectedDtype": "uint8",
                "receivedDtype": str(array.dtype),
            },
            suggestions=[
                "Convert the binary mask to uint8 with values strictly in {0, 1}: `(mask != 0).astype(np.uint8)`.",
            ],
            operation_id=operation_id,
        )

    if array.size == 0:
        raise ValidationError(
            "Binary mask array must have non-zero dimensions along every axis.",
            code="INVALID_ARGUMENT",
            http_status=400,
            details={
                "reason": "EMPTY_MASK_SHAPE",
                "receivedShape": [int(v) for v in array.shape],
            },
            operation_id=operation_id,
        )

    if expected_dimensions_xyz is not None:
        if len(expected_dimensions_xyz) != 3:
            raise ValidationError(
                "expected_dimensions_xyz must be a 3-element integer sequence [dx, dy, dz].",
                code="INVALID_ARGUMENT",
                http_status=400,
                operation_id=operation_id,
            )
        dx, dy, dz = (int(v) for v in expected_dimensions_xyz)
        expected_zyx = (dz, dy, dx)
        actual_shape = tuple(int(v) for v in array.shape)
        if actual_shape != expected_zyx:
            transposed_xyz = actual_shape == (dx, dy, dz) and dx != dz
            hint = (
                f"Received XYZ shape {list(actual_shape)} instead of ZYX shape {list(expected_zyx)}; transpose via `np.transpose(arr, (2, 1, 0))`."
                if transposed_xyz
                else f"Provide a ZYX array of shape {list(expected_zyx)} matching dimensionsXYZ {[dx, dy, dz]}."
            )
            raise ValidationError(
                f"Mask array shape {list(actual_shape)} does not match expected ZYX shape {list(expected_zyx)} (dimensionsXYZ={[dx, dy, dz]}).",
                code="INVALID_ARGUMENT",
                http_status=400,
                details={
                    "reason": "AXIS_ORDER_MISMATCH" if transposed_xyz else "SHAPE_MISMATCH",
                    "expectedShapeZYX": [dz, dy, dx],
                    "expectedDimensionsXYZ": [dx, dy, dz],
                    "receivedShape": list(actual_shape),
                    "suspectedXyzTransposition": transposed_xyz,
                },
                suggestions=[hint],
                operation_id=operation_id,
            )

    max_val = int(array.max())
    if max_val > 1:
        raise ValidationError(
            f"Binary mask array must contain only values {{0, 1}}, found max value {max_val}.",
            code="INVALID_ARGUMENT",
            http_status=400,
            details={
                "reason": "NON_BINARY_MASK_VALUES",
                "maxValue": max_val,
            },
            suggestions=[
                "Threshold or binarize the mask so every voxel is strictly 0 or 1.",
            ],
            operation_id=operation_id,
        )

    return np.ascontiguousarray(array, dtype=np.uint8)


def pack_binary_mask_lsb(mask_zyx: Any, *, operation_id: str | None = None) -> bytes:
    """Pack a validated 3D binary ZYX `uint8` array into row-padded LSB-first bit-packed bytes."""
    np = require_numpy("Binary mask bit-packing")
    u8 = validate_binary_mask_array(mask_zyx, operation_id=operation_id)
    packed = np.ascontiguousarray(np.packbits(u8, axis=2, bitorder="little"))
    return packed.tobytes(order="C")


def unpack_binary_mask_lsb(
    raw_bytes: bytes,
    dimensions_xyz: tuple[int, int, int],
    *,
    operation_id: str | None = None,
) -> Any:
    """Unpack row-padded LSB-first bit-packed mask bytes into a contiguous ZYX `uint8` `{0, 1}` array."""
    np = require_numpy("Binary mask bit-unpacking")
    dx, dy, dz = (int(v) for v in dimensions_xyz)
    row_stride = (dx + 7) // 8
    expected_len = dz * dy * row_stride
    if len(raw_bytes) != expected_len:
        raise ValidationError(
            f"Packed mask byte length {len(raw_bytes)} does not match expected {expected_len} bytes for dimensionsXYZ {[dx, dy, dz]}.",
            code="CORRUPT_ASSET",
            http_status=422,
            details={
                "actualByteLength": len(raw_bytes),
                "expectedByteLength": expected_len,
                "dimensionsXYZ": [dx, dy, dz],
            },
            operation_id=operation_id,
        )
    packed = np.frombuffer(raw_bytes, dtype=np.uint8).reshape((dz, dy, row_stride))
    unpacked = np.unpackbits(packed, axis=2, count=dx, bitorder="little")
    return np.ascontiguousarray(unpacked, dtype=np.uint8)


def compute_packed_mask_sha256(mask_zyx: Any, *, operation_id: str | None = None) -> str:
    """Compute canonical Core SHA-256 digest of a 3D binary ZYX mask's row-padded LSB-first bits."""
    return hashlib.sha256(pack_binary_mask_lsb(mask_zyx, operation_id=operation_id)).hexdigest()


@dataclass
class LocalVolumeRoi:
    """
    Explicitly allocated local CT/volume ROI NumPy array with exact ZYX<->XYZ spatial geometry.

    - `array` has shape `(dz, dy, dx)` in ZYX C-order (`x-fastest`).
    - `local_voxel_to_world` is a 16-element row-major 4x4 affine mapping local `(lx, ly, lz)`
      voxel center coordinates into patient LPS millimeters.
    - `local_zyx_to_world_lps(lz, ly, lx) == global_xyz_to_world_lps(x0 + lx, y0 + ly, z0 + lz)`.
    """

    array: Any
    source_volume: ArtifactRef
    source_volume_digest_sha256: str
    source_grid: dict[str, Any]
    roi_grid: dict[str, Any]
    roi_ijk: tuple[int, int, int, int, int, int]
    offset_xyz: tuple[int, int, int]
    dimensions_xyz: tuple[int, int, int]
    shape_zyx: tuple[int, int, int]
    local_voxel_to_world: tuple[float, ...]
    local_origin_lps: tuple[float, float, float]
    crop_to_source_affine: tuple[float, ...]
    intensity_unit: str
    sha256: str
    verified_input_digest_sha256: str | None = None

    def local_zyx_to_global_xyz(self, lz: int, ly: int, lx: int) -> tuple[int, int, int]:
        """Convert local ZYX array indices `(lz, ly, lx)` to global XYZ voxel indices `(gx, gy, gz)`."""
        x0, y0, z0 = self.offset_xyz
        return (x0 + int(lx), y0 + int(ly), z0 + int(lz))

    def local_xyz_to_world_lps(self, lx: float, ly: float, lz: float) -> tuple[float, float, float]:
        """Map local XYZ voxel center `(lx, ly, lz)` to patient LPS millimeters via `local_voxel_to_world`."""
        return voxel_xyz_to_world_lps(self.local_voxel_to_world, lx, ly, lz)

    def local_zyx_to_world_lps(self, lz: float, ly: float, lx: float) -> tuple[float, float, float]:
        """Map local NumPy ZYX index `(lz, ly, lx)` to patient LPS millimeters via `local_voxel_to_world`."""
        return voxel_xyz_to_world_lps(self.local_voxel_to_world, lx, ly, lz)

    def global_xyz_to_world_lps(self, gx: float, gy: float, gz: float) -> tuple[float, float, float]:
        """Map global XYZ voxel center `(gx, gy, gz)` to patient LPS millimeters via `source_grid.voxelToWorld`."""
        return voxel_xyz_to_world_lps(self.source_grid["voxelToWorld"], gx, gy, gz)


@dataclass
class LocalMaskRoi:
    """
    Explicitly allocated local binary segmentation mask ROI with exact spatial metadata.

    - `array` is a mutable caller-owned `uint8` `{0, 1}` NumPy array of shape `(dz, dy, dx)` in ZYX order.
    - Mutating `array` in Python memory NEVER mutates server state until explicitly submitted.
    - Retains the immutable read-time snapshot (`_original_bytes` & `before_packed_sha256`) so
      `build_bitmap_xor_patch()` and `apply_mask_array()` can verify pre-values and transmit compact XOR patches.
    """

    array: Any
    segmentation: ArtifactRef
    segment_id: str
    segment_number: int
    segment_label: str
    source_grid: dict[str, Any]
    roi_grid: dict[str, Any]
    roi_ijk: tuple[int, int, int, int, int, int]
    offset_xyz: tuple[int, int, int]
    dimensions_xyz: tuple[int, int, int]
    shape_zyx: tuple[int, int, int]
    local_voxel_to_world: tuple[float, ...]
    local_origin_lps: tuple[float, float, float]
    crop_to_source_affine: tuple[float, ...]
    before_packed_sha256: str
    before_raw_u8_sha256: str
    source_volume: ArtifactRef | None = None
    source_volume_digest_sha256: str | None = None
    source_segmentation_content_digest_sha256: str | None = None
    source_segment_logical_mask_sha256: str | None = None
    verified_input_digest_sha256: str | None = None
    _original_bytes: bytes = field(repr=False, default=b"")

    def local_zyx_to_global_xyz(self, lz: int, ly: int, lx: int) -> tuple[int, int, int]:
        """Convert local ZYX array indices `(lz, ly, lx)` to global XYZ voxel indices `(gx, gy, gz)`."""
        x0, y0, z0 = self.offset_xyz
        return (x0 + int(lx), y0 + int(ly), z0 + int(lz))

    def local_xyz_to_world_lps(self, lx: float, ly: float, lz: float) -> tuple[float, float, float]:
        """Map local XYZ voxel center `(lx, ly, lz)` to patient LPS millimeters via `local_voxel_to_world`."""
        return voxel_xyz_to_world_lps(self.local_voxel_to_world, lx, ly, lz)

    def local_zyx_to_world_lps(self, lz: float, ly: float, lx: float) -> tuple[float, float, float]:
        """Map local NumPy ZYX index `(lz, ly, lx)` to patient LPS millimeters via `local_voxel_to_world`."""
        return voxel_xyz_to_world_lps(self.local_voxel_to_world, lx, ly, lz)

    def global_xyz_to_world_lps(self, gx: float, gy: float, gz: float) -> tuple[float, float, float]:
        """Map global XYZ voxel center `(gx, gy, gz)` to patient LPS millimeters via `source_grid.voxelToWorld`."""
        return voxel_xyz_to_world_lps(self.source_grid["voxelToWorld"], gx, gy, gz)

    def original_array(self) -> Any:
        """Return a fresh `uint8` ZYX NumPy copy of the unmodified ROI read from Core."""
        np = require_numpy("LocalMaskRoi.original_array")
        return np.frombuffer(self._original_bytes, dtype=np.uint8).reshape(self.shape_zyx).copy()

    def copy_array(self) -> Any:
        """Return a fresh `uint8` ZYX NumPy copy of the current local `array`."""
        np = require_numpy("LocalMaskRoi.copy_array")
        return np.array(self.array, copy=True)

    def diff_summary(self, updated_array: Any | None = None) -> dict[str, Any]:
        """Compute local before/after voxel counts, added/removed counts, and packed-lsb digests."""
        np = require_numpy("LocalMaskRoi.diff_summary")
        before = self.original_array()
        after = validate_binary_mask_array(
            self.array if updated_array is None else updated_array,
            expected_dimensions_xyz=self.dimensions_xyz,
        )
        added = int(np.count_nonzero((before == 0) & (after == 1)))
        removed = int(np.count_nonzero((before == 1) & (after == 0)))
        return {
            "segmentId": self.segment_id,
            "roiIjk": list(self.roi_ijk),
            "shapeZYX": list(self.shape_zyx),
            "beforeVoxelCount": int(np.count_nonzero(before)),
            "afterVoxelCount": int(np.count_nonzero(after)),
            "addedVoxels": added,
            "removedVoxels": removed,
            "changedVoxels": added + removed,
            "netDeltaVoxels": added - removed,
            "beforePackedSha256": self.before_packed_sha256,
            "afterPackedSha256": compute_packed_mask_sha256(after),
        }

    def build_bitmap_xor_patch(
        self,
        updated_array: Any | None = None,
        *,
        operation_id: str | None = "segmentation.applyPatch",
    ) -> dict[str, Any]:
        """
        Validate `updated_array` (or `self.array`) and build a Core-compatible `bitmap-xor`
        patch specification against the unmodified ROI snapshot read from Core.
        """
        np = require_numpy("LocalMaskRoi.build_bitmap_xor_patch")
        before = self.original_array()
        after = validate_binary_mask_array(
            self.array if updated_array is None else updated_array,
            expected_dimensions_xyz=self.dimensions_xyz,
            operation_id=operation_id,
        )
        xor_mask = np.bitwise_xor(before, after)
        xor_packed_bytes = pack_binary_mask_lsb(xor_mask, operation_id=operation_id)
        return {
            "segmentId": self.segment_id,
            "bboxIjk": list(self.roi_ijk),
            "expectedBeforeDigestSha256": self.before_packed_sha256,
            "patchEncoding": "bitmap-xor",
            "payloadBase64": base64.b64encode(xor_packed_bytes).decode("ascii"),
        }


@dataclass(frozen=True)
class AlgorithmRoiArrays:
    """Decoded local volume and optional local mask arrays returned by `algorithm.read_roi_arrays`."""

    raw: dict[str, Any]
    volume: LocalVolumeRoi | None
    mask: LocalMaskRoi | None
    source_volume: ArtifactRef
    source_volume_digest_sha256: str
    source_grid: dict[str, Any]
    roi_grid: dict[str, Any]
    roi_ijk: tuple[int, int, int, int, int, int]
    offset_xyz: tuple[int, int, int]
    verified_input_digest_sha256: str


def decode_read_mask_roi(
    read_mask_output: Mapping[str, Any],
    *,
    source_grid: Mapping[str, Any],
    source_volume: ArtifactRef | None = None,
    source_segmentation_content_digest_sha256: str | None = None,
    source_segment_logical_mask_sha256: str | None = None,
    operation_id: str = "segmentation.readMask",
) -> LocalMaskRoi:
    """Decode a `segmentation.readMask` response into a validated `LocalMaskRoi` with NumPy array."""
    np = require_numpy("Decoding segmentation.readMask into LocalMaskRoi")
    validated_source_grid = validate_regular_grid(source_grid)
    roi_ijk = validate_roi_ijk(read_mask_output["roiIjk"], validated_source_grid["dimensionsXYZ"])
    x0, x1, y0, y1, z0, z1 = roi_ijk
    dx, dy, dz = x1 - x0, y1 - y0, z1 - z0
    roi_grid, crop_affine = compute_roi_grid(validated_source_grid, roi_ijk)

    raw_bytes = base64.b64decode(str(read_mask_output["dataBase64"]), validate=True)
    actual_sha = hashlib.sha256(raw_bytes).hexdigest()
    expected_sha = str(read_mask_output["dataSha256"]).lower()
    if actual_sha != expected_sha:
        raise ValidationError(
            "Decoded segmentation.readMask payload SHA-256 mismatch.",
            code="CORRUPT_ASSET",
            http_status=422,
            details={"expectedSha256": expected_sha, "actualSha256": actual_sha},
            operation_id=operation_id,
        )

    encoding = str(read_mask_output["encoding"])
    if encoding == "u8-base64":
        expected_len = dx * dy * dz
        if len(raw_bytes) != expected_len:
            raise ValidationError(
                f"Decoded u8-base64 mask length {len(raw_bytes)} does not match expected {expected_len} bytes.",
                code="CORRUPT_ASSET",
                http_status=422,
                operation_id=operation_id,
            )
        arr = np.frombuffer(raw_bytes, dtype=np.uint8).reshape((dz, dy, dx)).copy()
        validate_binary_mask_array(arr, expected_dimensions_xyz=(dx, dy, dz), operation_id=operation_id)
        before_packed_sha = compute_packed_mask_sha256(arr, operation_id=operation_id)
        before_raw_u8_sha = actual_sha
    elif encoding == "packed-lsb":
        arr = unpack_binary_mask_lsb(raw_bytes, (dx, dy, dz), operation_id=operation_id)
        before_packed_sha = actual_sha
        before_raw_u8_sha = hashlib.sha256(arr.tobytes(order="C")).hexdigest()
    else:
        raise ValidationError(
            f"Unsupported mask encoding {encoding!r}.",
            code="UNSUPPORTED_FORMAT",
            http_status=422,
            operation_id=operation_id,
        )

    phys = read_mask_output.get("physicalMapping")
    if isinstance(phys, Mapping) and isinstance(phys.get("voxelToWorld"), Sequence):
        local_mat = tuple(float(v) for v in phys["voxelToWorld"])
        local_origin = (float(phys["originLPS"][0]), float(phys["originLPS"][1]), float(phys["originLPS"][2]))
    else:
        local_mat = tuple(float(v) for v in roi_grid["voxelToWorld"])
        local_origin = (local_mat[3], local_mat[7], local_mat[11])

    orig_bytes = arr.tobytes(order="C")
    return LocalMaskRoi(
        array=arr,
        segmentation=ArtifactRef.parse(read_mask_output["segmentation"]),
        segment_id=str(read_mask_output["segmentId"]),
        segment_number=int(read_mask_output["segmentNumber"]),
        segment_label=str(read_mask_output["segmentLabel"]),
        source_grid=validated_source_grid,
        roi_grid=roi_grid,
        roi_ijk=roi_ijk,
        offset_xyz=(x0, y0, z0),
        dimensions_xyz=(dx, dy, dz),
        shape_zyx=(dz, dy, dx),
        local_voxel_to_world=local_mat,
        local_origin_lps=local_origin,
        crop_to_source_affine=tuple(float(v) for v in crop_affine),
        before_packed_sha256=before_packed_sha,
        before_raw_u8_sha256=before_raw_u8_sha,
        source_volume=source_volume,
        source_segmentation_content_digest_sha256=source_segmentation_content_digest_sha256,
        source_segment_logical_mask_sha256=source_segment_logical_mask_sha256,
        _original_bytes=orig_bytes,
    )


def decode_algorithm_roi_arrays(
    roi_output: Mapping[str, Any],
    *,
    operation_id: str = "algorithm.readRoiInput",
) -> AlgorithmRoiArrays:
    """Decode an `algorithm.readRoiInput` response into `LocalVolumeRoi` and optional `LocalMaskRoi`."""
    np = require_numpy("Decoding algorithm.readRoiInput into NumPy arrays")
    source_grid = validate_regular_grid(roi_output["sourceGrid"])
    roi_grid = validate_regular_grid(roi_output["roiGrid"])
    roi_ijk = validate_roi_ijk(roi_output["roiIjk"], source_grid["dimensionsXYZ"])
    x0, x1, y0, y1, z0, z1 = roi_ijk
    dx, dy, dz = x1 - x0, y1 - y0, z1 - z0
    offset_xyz = (x0, y0, z0)
    local_mat = tuple(float(v) for v in roi_grid["voxelToWorld"])
    local_origin = (local_mat[3], local_mat[7], local_mat[11])
    crop_affine = tuple(float(v) for v in roi_output["cropToSourceAffine"])
    source_vol = ArtifactRef.parse(roi_output["sourceVolume"])
    source_vol_digest = str(roi_output["sourceVolumeDigestSha256"])
    verified_input_digest = str(roi_output["verifiedInputDigestSha256"])

    volume_roi_obj: LocalVolumeRoi | None = None
    vol_data = roi_output.get("volumeRoi")
    if isinstance(vol_data, Mapping):
        dtype_name = str(vol_data["dtype"])
        if dtype_name not in _VOLUME_DTYPE_SPEC:
            raise ValidationError(
                f"Unsupported volume dtype {dtype_name!r}.",
                code="UNSUPPORTED_FORMAT",
                http_status=422,
                operation_id=operation_id,
            )
        vol_bytes = base64.b64decode(str(vol_data["dataBase64"]), validate=True)
        vol_sha = hashlib.sha256(vol_bytes).hexdigest()
        expected_vol_sha = str(vol_data["sha256"]).lower()
        if vol_sha != expected_vol_sha:
            raise ValidationError(
                "Decoded algorithm.readRoiInput volumeRoi SHA-256 mismatch.",
                code="CORRUPT_ASSET",
                http_status=422,
                details={"expectedSha256": expected_vol_sha, "actualSha256": vol_sha},
                operation_id=operation_id,
            )
        np_dtype = np.dtype(_VOLUME_DTYPE_SPEC[dtype_name])
        expected_shape = (dz, dy, dx)
        expected_len = dx * dy * dz * int(np_dtype.itemsize)
        if len(vol_bytes) != expected_len:
            raise ValidationError(
                f"Decoded volumeRoi byte length {len(vol_bytes)} does not match expected {expected_len} bytes.",
                code="CORRUPT_ASSET",
                http_status=422,
                operation_id=operation_id,
            )
        vol_arr = np.frombuffer(vol_bytes, dtype=np_dtype).reshape(expected_shape).copy()
        volume_roi_obj = LocalVolumeRoi(
            array=vol_arr,
            source_volume=source_vol,
            source_volume_digest_sha256=source_vol_digest,
            source_grid=source_grid,
            roi_grid=roi_grid,
            roi_ijk=roi_ijk,
            offset_xyz=offset_xyz,
            dimensions_xyz=(dx, dy, dz),
            shape_zyx=expected_shape,
            local_voxel_to_world=local_mat,
            local_origin_lps=local_origin,
            crop_to_source_affine=crop_affine,
            intensity_unit=str(roi_output.get("intensityUnit", "HU")),
            sha256=vol_sha,
            verified_input_digest_sha256=verified_input_digest,
        )

    mask_roi_obj: LocalMaskRoi | None = None
    mask_data = roi_output.get("maskRoi")
    if isinstance(mask_data, Mapping):
        mask_bytes = base64.b64decode(str(mask_data["dataBase64"]), validate=True)
        mask_sha = hashlib.sha256(mask_bytes).hexdigest()
        expected_mask_sha = str(mask_data["sha256"]).lower()
        if mask_sha != expected_mask_sha:
            raise ValidationError(
                "Decoded algorithm.readRoiInput maskRoi SHA-256 mismatch.",
                code="CORRUPT_ASSET",
                http_status=422,
                details={"expectedSha256": expected_mask_sha, "actualSha256": mask_sha},
                operation_id=operation_id,
            )
        encoding = str(mask_data["encoding"])
        if encoding == "u8-base64":
            expected_mask_len = dx * dy * dz
            if len(mask_bytes) != expected_mask_len:
                raise ValidationError(
                    f"Decoded algorithm.readRoiInput maskRoi byte length {len(mask_bytes)} does not match expected {expected_mask_len} bytes.",
                    code="CORRUPT_ASSET",
                    http_status=422,
                    details={
                        "actualByteLength": len(mask_bytes),
                        "expectedByteLength": expected_mask_len,
                        "dimensionsXYZ": [dx, dy, dz],
                    },
                    operation_id=operation_id,
                )
            mask_arr = np.frombuffer(mask_bytes, dtype=np.uint8).reshape((dz, dy, dx)).copy()
            validate_binary_mask_array(mask_arr, expected_dimensions_xyz=(dx, dy, dz), operation_id=operation_id)
            before_packed_sha = compute_packed_mask_sha256(mask_arr, operation_id=operation_id)
            before_raw_u8_sha = mask_sha
        elif encoding == "packed-lsb":
            mask_arr = unpack_binary_mask_lsb(mask_bytes, (dx, dy, dz), operation_id=operation_id)
            before_packed_sha = mask_sha
            before_raw_u8_sha = hashlib.sha256(mask_arr.tobytes(order="C")).hexdigest()
        else:
            raise ValidationError(
                f"Unsupported maskRoi encoding {encoding!r}.",
                code="UNSUPPORTED_FORMAT",
                http_status=422,
                operation_id=operation_id,
            )

        seg_ref = ArtifactRef.parse(roi_output["sourceSegmentation"])
        orig_bytes = mask_arr.tobytes(order="C")
        mask_roi_obj = LocalMaskRoi(
            array=mask_arr,
            segmentation=seg_ref,
            segment_id=str(mask_data["segmentId"]),
            segment_number=int(mask_data["segmentNumber"]),
            segment_label=str(mask_data["label"]),
            source_grid=source_grid,
            roi_grid=roi_grid,
            roi_ijk=roi_ijk,
            offset_xyz=offset_xyz,
            dimensions_xyz=(dx, dy, dz),
            shape_zyx=(dz, dy, dx),
            local_voxel_to_world=local_mat,
            local_origin_lps=local_origin,
            crop_to_source_affine=crop_affine,
            before_packed_sha256=before_packed_sha,
            before_raw_u8_sha256=before_raw_u8_sha,
            source_volume=source_vol,
            source_volume_digest_sha256=source_vol_digest,
            source_segmentation_content_digest_sha256=roi_output.get("sourceSegmentationContentDigestSha256"),
            source_segment_logical_mask_sha256=roi_output.get("sourceSegmentLogicalMaskSha256"),
            verified_input_digest_sha256=verified_input_digest,
            _original_bytes=orig_bytes,
        )

    return AlgorithmRoiArrays(
        raw=dict(roi_output),
        volume=volume_roi_obj,
        mask=mask_roi_obj,
        source_volume=source_vol,
        source_volume_digest_sha256=source_vol_digest,
        source_grid=source_grid,
        roi_grid=roi_grid,
        roi_ijk=roi_ijk,
        offset_xyz=offset_xyz,
        verified_input_digest_sha256=verified_input_digest,
    )
