"""External algorithm gateway worker operations (MS-57 / ALG-01).

Implements Medical Spatial plan §8.4, §9.2, §13 & Decisions D07, D11, T3:
- `algorithm.readRoi`: read-only mmap ROI subvolume + D05 chunk-local binary mask
  extraction with exact crop-to-source offset, shifted RegularGrid, affine, and
  canonical SHA-256 digests.
- `algorithm.applyMask`: pre-publish verification and D05 Zstd checkpoint staging
  for externally computed local ROI or full-grid binary masks (`local-mask-draft`
  or `derived-segmentation`), enforcing:
  - Defense-in-depth executable / plugin rejection (`EXECUTABLE_PLUGIN_FORBIDDEN`),
  - Pre-allocation memory budget (`resolve_worker_memory_budget` -> `LIMIT_EXCEEDED`),
  - Exact dtype (`uint8`) and binary `{0, 1}` value enforcement,
  - Exact grid/ROI bounds and strict out-of-ROI modification rejection
    (`PERMISSION_DENIED`, `OUT_OF_ROI_BOUNDS`, zero staged outputs),
  - Canonical D05 slice/logical/object digests (preserving DICOM coded entries)
    and exact pairwise overlap summary updates for independent human review.

Uses ONLY NumPy + Zstandard (ZERO eager VTK / SimpleITK imports).
"""

from __future__ import annotations

import base64
import hashlib
import json
import mmap
import pathlib
import re
from collections.abc import Callable
from typing import Any

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    sanitize_public_text,
)
from .geometry import SCHEMA_VERSION
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MASK_CHECKPOINT_ENCODING_VERSION,
    MASK_CHECKPOINT_SCHEMA_VERSION,
    MaskCheckpointReader,
    MaskCodecError,
    compute_empty_logical_mask_sha256,
)
from .seg_import import (
    compute_canonical_slice_digest,
    compute_object_digest_sha256,
)
from .spatial_compute import (
    SpatialComputeError,
    _validate_standardized_regular_grid,
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)

FORBIDDEN_EXECUTABLE_EXTENSIONS = frozenset(
    {
        ".py",
        ".pyc",
        ".pyo",
        ".pyw",
        ".so",
        ".dll",
        ".dylib",
        ".exe",
        ".bat",
        ".cmd",
        ".ps1",
        ".sh",
        ".bash",
        ".zsh",
        ".js",
        ".mjs",
        ".cjs",
        ".ts",
        ".tsx",
        ".jsx",
        ".wasm",
        ".jar",
        ".class",
        ".msi",
        ".com",
        ".scr",
        ".vbs",
        ".rb",
        ".pl",
        ".php",
        ".elf",
        ".node",
    }
)

VOLUME_DTYPE_MAP: dict[str, np.dtype[Any]] = {
    "int16": np.dtype("<i2"),
    "uint16": np.dtype("<u2"),
    "float32": np.dtype("<f4"),
    "uint8": np.dtype("<u1"),
}


class AlgorithmGatewayError(Exception):
    """Structured path-redacted error for external algorithm gateway operations."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        suggestions: list[str] | None = None,
    ) -> None:
        safe_message = sanitize_public_text(
            message,
            f"External algorithm gateway operation failed with {code}.",
        )
        super().__init__(safe_message)
        self.code = code
        self.message = safe_message
        self.details = details
        self.retryable = retryable
        self.suggestions = suggestions

    def to_error_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.details is not None:
            payload["details"] = self.details
        if self.suggestions is not None:
            payload["suggestions"] = self.suggestions
        return payload


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _round_volume(value: float) -> float:
    return _norm_zero(float(value))


def _sha256_hex(data: bytes | memoryview) -> str:
    return hashlib.sha256(data).hexdigest()


def _empty_slice_token(nx: int, ny: int) -> str:
    return hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()


def _logical_sha_from_slice_digests(
    nx: int, ny: int, nz: int, slice_digests: list[str]
) -> str:
    canonical_doc = json.dumps(
        {
            "version": 1,
            "dimensionsXYZ": [int(nx), int(ny), int(nz)],
            "sliceDigests": slice_digests,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(canonical_doc).hexdigest()


def _classify_overlap_relation(ov_count: int, cnt_a: int, cnt_b: int) -> str:
    if ov_count == 0:
        return "disjoint"
    if ov_count == cnt_a and ov_count == cnt_b:
        return "identical"
    if ov_count == cnt_b:
        return "a_contains_b"
    if ov_count == cnt_a:
        return "b_contains_a"
    return "partial_overlap"


_SHEBANG_LINE_RE = re.compile(
    r"^#![ \t]*(?:/[\x21-\x7e]+|[A-Za-z0-9._-]+(?:/[\x21-\x7e]+)*)(?:[ \t]+[\x20-\x7e]*)?$"
)


def _is_plausible_shebang_header(header: bytes) -> bool:
    if len(header) < 3 or header[:2] != b"#!":
        return False
    line_end = len(header)
    for i in range(2, len(header)):
        b = header[i]
        if b in (0x0A, 0x0D):
            line_end = i
            break
        if b == 0x00 or (b < 0x20 and b != 0x09) or b > 0x7E:
            return False
    try:
        first_line = header[:line_end].decode("ascii")
    except UnicodeDecodeError:
        return False
    return bool(_SHEBANG_LINE_RE.match(first_line))


def _detect_executable_magic(header: bytes) -> str | None:
    if len(header) >= 4:
        if header[:4] == b"\x7fELF":
            return "ELF_BINARY"
        if header[:4] == b"\x00asm":
            return "WASM_BINARY"
        if header[:4] in (
            b"\xfe\xed\xfa\xce",
            b"\xce\xfa\xed\xfe",
            b"\xfe\xed\xfa\xcf",
            b"\xcf\xfa\xed\xfe",
            b"\xca\xfe\xba\xbe",
            b"\xbe\xba\xfe\xca",
        ):
            return "MACHO_BINARY"
    if len(header) >= 2:
        if _is_plausible_shebang_header(header):
            return "SHEBANG_SCRIPT"
        if header[:2] == b"MZ":
            if (len(header) >= 4 and header[2:4] == b"\x90\x00") or (
                b"PE\x00\x00" in header
            ):
                return "PE_EXECUTABLE"
    return None


def _assert_not_executable_upload(file_name: str, header: bytes) -> None:
    lower = file_name.strip().lower()
    dot_idx = lower.rfind(".")
    if dot_idx > 0:
        ext = lower[dot_idx:]
        if ext in FORBIDDEN_EXECUTABLE_EXTENSIONS:
            raise AlgorithmGatewayError(
                "UNSUPPORTED_FORMAT",
                (
                    f"Uploaded file '{file_name}' uses forbidden executable/plugin extension '{ext}'. "
                    "Medical Spatial never loads or executes uploaded plugins."
                ),
                details={
                    "reason": "EXECUTABLE_PLUGIN_FORBIDDEN",
                    "fileName": file_name,
                    "detectedExtension": ext,
                },
            )
    magic = _detect_executable_magic(header)
    if magic is not None:
        raise AlgorithmGatewayError(
            "UNSUPPORTED_FORMAT",
            (
                f"Uploaded file '{file_name}' contains executable/script binary signature ({magic}). "
                "Medical Spatial never loads or executes uploaded plugins."
            ),
            details={
                "reason": "EXECUTABLE_PLUGIN_FORBIDDEN",
                "fileName": file_name,
                "detectedSignature": magic,
            },
        )


def _check_memory_budget_or_raise(
    estimated_bytes: int,
    raw_limits: Any,
    *,
    context_label: str,
    extra_details: dict[str, Any] | None = None,
) -> None:
    budget_bytes, reserved_bytes, available_heavy, _batch = (
        resolve_worker_memory_budget(raw_limits)
    )
    if estimated_bytes > available_heavy:
        raise AlgorithmGatewayError(
            "LIMIT_EXCEEDED",
            (
                f"{context_label} estimated {estimated_bytes} bytes exceeds available heavy worker "
                f"budget of {available_heavy} bytes (total={budget_bytes}, reservedInteractive={reserved_bytes})."
            ),
            retryable=False,
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "estimatedBytes": int(estimated_bytes),
                "budgetBytes": int(budget_bytes),
                "reservedInteractiveBytes": int(reserved_bytes),
                "availableHeavyBytes": int(available_heavy),
                **(extra_details or {}),
            },
            suggestions=[
                "Narrow the ROI bounding box or increase worker memory budget (maxMemoryBytes).",
            ],
        )


def _validate_grid_or_raise(
    grid: Any,
) -> tuple[dict[str, Any], np.ndarray, float, float]:
    try:
        return _validate_standardized_regular_grid(grid)
    except SpatialComputeError as exc:
        raise AlgorithmGatewayError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _validate_roi_within_grid(
    roi: Any, dims_xyz: tuple[int, int, int], *, field_name: str = "roiIjk"
) -> tuple[int, int, int, int, int, int]:
    if not isinstance(roi, list) or len(roi) != 6 or not all(_is_strict_int(v) for v in roi):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            f"{field_name} must be a 6-integer tuple [x0, x1, y0, y1, z0, z1].",
            details={"field": field_name},
        )
    x0, x1, y0, y1, z0, z1 = (int(v) for v in roi)
    nx, ny, nz = dims_xyz
    if (
        x0 < 0
        or x1 > nx
        or x1 <= x0
        or y0 < 0
        or y1 > ny
        or y1 <= y0
        or z0 < 0
        or z1 > nz
        or z1 <= z0
    ):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            f"{field_name} [{x0}, {x1}, {y0}, {y1}, {z0}, {z1}] is out of bounds for grid [{nx}, {ny}, {nz}].",
            details={
                "reason": "OUT_OF_GRID_BOUNDS",
                "field": field_name,
                "roiIjk": [x0, x1, y0, y1, z0, z1],
                "dimensionsXYZ": [nx, ny, nz],
            },
        )
    return (x0, x1, y0, y1, z0, z1)


def _resolve_path_or_raise(
    raw_path: Any,
    *,
    field_name: str,
    allowed_root: Any,
    must_exist: bool,
) -> pathlib.Path:
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            f"{field_name} must be a non-empty path.",
            details={"field": field_name},
        )
    try:
        resolved = _resolve_authorized_path(
            raw_path,
            allowed_root=allowed_root,
            label=field_name,
        )
    except DicomDecodeError as exc:
        raise AlgorithmGatewayError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc
    if must_exist and not resolved.exists():
        raise AlgorithmGatewayError(
            "RESOURCE_NOT_FOUND",
            f"{field_name} does not exist.",
            details={"field": field_name},
        )
    return resolved


def _read_checkpoint_roi_u8(
    manifest: dict[str, Any],
    payload_path: pathlib.Path | None,
    roi_ijk: tuple[int, int, int, int, int, int],
) -> np.ndarray:
    """Decode ONLY intersecting D05 Zstd chunks into a uint8 {0, 1} ZYX array for roi_ijk."""
    x0, x1, y0, y1, z0, z1 = roi_ijk
    out = np.zeros((z1 - z0, y1 - y0, x1 - x0), dtype=np.uint8)
    if manifest.get("empty", False) or payload_path is None:
        return out
    bbox = manifest.get("bboxXYZ")
    if not isinstance(bbox, list) or len(bbox) != 6:
        return out
    bx0, bx1, by0, by1, bz0, bz1 = (int(v) for v in bbox)
    ix0, ix1 = max(x0, bx0), min(x1, bx1)
    iy0, iy1 = max(y0, by0), min(y1, by1)
    iz0, iz1 = max(z0, bz0), min(z1, bz1)
    if ix0 >= ix1 or iy0 >= iy1 or iz0 >= iz1:
        return out

    try:
        with payload_path.open("rb") as fh:
            with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
                mv = memoryview(mm)
                reader: MaskCheckpointReader | None = None
                try:
                    reader = MaskCheckpointReader(manifest, mv)
                    for gz in range(iz0, iz1):
                        local_slice = reader.read_local_crop_slice(gz - bz0)
                        out[
                            gz - z0,
                            (iy0 - y0) : (iy1 - y0),
                            (ix0 - x0) : (ix1 - x0),
                        ] = local_slice[
                            (iy0 - by0) : (iy1 - by0),
                            (ix0 - bx0) : (ix1 - bx0),
                        ]
                finally:
                    if reader is not None:
                        inner = getattr(reader, "_payload", None)
                        if isinstance(inner, memoryview):
                            inner.release()
                        reader = None
                    mv.release()
        return out
    except MaskCodecError as exc:
        raise AlgorithmGatewayError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc


def _build_roi_grid(
    source_grid: dict[str, Any],
    source_mat: np.ndarray,
    roi_ijk: tuple[int, int, int, int, int, int],
) -> tuple[dict[str, Any], list[float]]:
    x0, x1, y0, y1, z0, z1 = roi_ijk
    rx, ry, rz = x1 - x0, y1 - y0, z1 - z0
    crop_to_source = np.array(
        [
            [1.0, 0.0, 0.0, float(x0)],
            [0.0, 1.0, 0.0, float(y0)],
            [0.0, 0.0, 1.0, float(z0)],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    roi_mat = source_mat @ crop_to_source
    roi_grid = {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": dict(source_grid["spatial"]),
        "dimensionsXYZ": [int(rx), int(ry), int(rz)],
        "voxelToWorld": [_norm_zero(float(v)) for v in roi_mat.reshape(16)],
        "storageOrder": str(source_grid["storageOrder"]),
        "dtype": str(source_grid["dtype"]),
    }
    crop_affine_list = [_norm_zero(float(v)) for v in crop_to_source.reshape(16)]
    return roi_grid, crop_affine_list


def run_algorithm_read_roi_operation(
    raw_payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Read an authorized ROI subvolume + optional binary mask with exact offset and digests."""
    if not isinstance(raw_payload, dict):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "algorithm.readRoi payload must be a JSON object.",
        )

    validated_grid, mat, _det, _voxel_vol = _validate_grid_or_raise(
        raw_payload.get("grid")
    )
    nx, ny, nz = (int(v) for v in validated_grid["dimensionsXYZ"])
    roi_ijk = _validate_roi_within_grid(raw_payload.get("roiIjk"), (nx, ny, nz))
    x0, x1, y0, y1, z0, z1 = roi_ijk
    rx, ry, rz = x1 - x0, y1 - y0, z1 - z0

    include_volume_data = raw_payload.get("includeVolumeData", True)
    if not isinstance(include_volume_data, bool):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "includeVolumeData must be a boolean.",
            details={"field": "includeVolumeData"},
        )

    volume_dtype_name = str(raw_payload.get("volumeDtype", validated_grid["dtype"]))
    if volume_dtype_name not in VOLUME_DTYPE_MAP:
        raise AlgorithmGatewayError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported volume dtype '{volume_dtype_name}'.",
            details={"dtype": volume_dtype_name},
        )
    np_dtype = VOLUME_DTYPE_MAP[volume_dtype_name]

    mask_encoding = str(raw_payload.get("maskEncoding", "u8-base64"))
    if mask_encoding not in ("u8-base64", "packed-lsb"):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            f"Unsupported maskEncoding '{mask_encoding}'.",
            details={"field": "maskEncoding"},
        )

    allowed_input_root = raw_payload.get("allowedInputRoot")
    raw_limits = raw_payload.get("limits")

    roi_voxels = rx * ry * rz
    est_bytes = 4096
    if include_volume_data:
        est_bytes += roi_voxels * int(np_dtype.itemsize) * 2
    seg_input = raw_payload.get("segment")
    if seg_input is not None:
        est_bytes += roi_voxels * 2 + nx * ny
    _check_memory_budget_or_raise(
        est_bytes,
        raw_limits,
        context_label="algorithm.readRoi",
        extra_details={"roiDimensionsXYZ": [rx, ry, rz]},
    )

    roi_grid, crop_to_source_affine = _build_roi_grid(validated_grid, mat, roi_ijk)

    volume_roi_out: dict[str, Any] | None = None
    if include_volume_data:
        vol_path = _resolve_path_or_raise(
            raw_payload.get("volumeAssetPath"),
            field_name="volumeAssetPath",
            allowed_root=allowed_input_root,
            must_exist=True,
        )
        expected_total_bytes = nx * ny * nz * int(np_dtype.itemsize)
        actual_file_size = vol_path.stat().st_size
        if actual_file_size != expected_total_bytes:
            raise AlgorithmGatewayError(
                "CORRUPT_ASSET",
                f"Volume compute asset size ({actual_file_size} bytes) does not match RegularGrid ({expected_total_bytes} bytes).",
                details={
                    "actualByteLength": int(actual_file_size),
                    "expectedByteLength": int(expected_total_bytes),
                },
            )
        # Read-only memmap; copy ONLY requested ROI slice
        mm = np.memmap(vol_path, dtype=np_dtype, mode="r", shape=(nz, ny, nx))
        try:
            subvol = np.ascontiguousarray(mm[z0:z1, y0:y1, x0:x1], dtype=np_dtype)
        finally:
            del mm
        raw_bytes = subvol.tobytes(order="C")
        volume_roi_out = {
            "dtype": volume_dtype_name,
            "storageOrder": "x-fastest",
            "arrayShapeZYX": [int(rz), int(ry), int(rx)],
            "byteLength": len(raw_bytes),
            "sha256": _sha256_hex(raw_bytes),
            "dataBase64": base64.b64encode(raw_bytes).decode("ascii"),
        }

    mask_roi_out: dict[str, Any] | None = None
    if seg_input is not None:
        if not isinstance(seg_input, dict):
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                "segment input must be an object or null.",
            )
        manifest = seg_input.get("checkpointManifest")
        if not isinstance(manifest, dict):
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                "segment.checkpointManifest is required.",
            )
        ckpt_path_raw = seg_input.get("checkpointPayloadPath")
        ckpt_path: pathlib.Path | None = None
        if ckpt_path_raw is not None:
            ckpt_path = _resolve_path_or_raise(
                ckpt_path_raw,
                field_name="segment.checkpointPayloadPath",
                allowed_root=allowed_input_root,
                must_exist=True,
            )

        roi_u8 = _read_checkpoint_roi_u8(manifest, ckpt_path, roi_ijk)
        non_empty_voxels = int(np.count_nonzero(roi_u8))
        slice_digests = [
            compute_canonical_slice_digest(roi_u8[dz]) for dz in range(rz)
        ]

        if mask_encoding == "packed-lsb":
            packed = np.packbits(roi_u8, axis=2, bitorder="little")
            row_stride = int(packed.shape[2])
            mask_bytes = np.ascontiguousarray(packed).tobytes(order="C")
            bit_order = "lsb-first"
        else:
            row_stride = int(rx)
            mask_bytes = np.ascontiguousarray(roi_u8, dtype=np.uint8).tobytes(order="C")
            bit_order = "uint8-boolean"

        mask_roi_out = {
            "segmentId": str(seg_input["segmentId"]),
            "segmentNumber": int(seg_input["segmentNumber"]),
            "label": str(seg_input["label"]),
            "encoding": mask_encoding,
            "bitOrder": bit_order,
            "rowStrideBytes": row_stride,
            "dimensionsXYZ": [int(rx), int(ry), int(rz)],
            "nonEmptyVoxelCount": non_empty_voxels,
            "byteLength": len(mask_bytes),
            "sha256": _sha256_hex(mask_bytes),
            "dataBase64": base64.b64encode(mask_bytes).decode("ascii"),
            "sliceDigestsSha256": slice_digests,
        }

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] algorithm.readRoi roi=[{x0},{x1},{y0},{y1},{z0},{z1}] vol={include_volume_data} mask={mask_roi_out is not None}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "roiIjk": [x0, x1, y0, y1, z0, z1],
        "roiOffsetIjk": [x0, y0, z0],
        "roiDimensionsXYZ": [rx, ry, rz],
        "roiGrid": roi_grid,
        "cropToSourceOffsetIjk": [x0, y0, z0],
        "cropToSourceAffine": crop_to_source_affine,
        "volumeRoi": volume_roi_out,
        "maskRoi": mask_roi_out,
    }


def _decode_uploaded_binary_mask(
    upload_path: pathlib.Path,
    *,
    file_name: str,
    expected_sha256: str,
    expected_byte_length: int,
    mask_format: str,
    mask_dtype: str,
    dims_xyz: tuple[int, int, int],
) -> tuple[np.ndarray, str, int]:
    """Read, verify digest, reject executables/bad dtypes/non-binary values, and return {0,1} ZYX uint8."""
    if mask_dtype != "uint8":
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            f"Unsupported binary mask dtype '{mask_dtype}'. Binary masks must use dtype 'uint8' with values strictly in {{0, 1}}.",
            details={
                "reason": "UNSUPPORTED_MASK_DTYPE",
                "declaredDtype": mask_dtype,
                "supportedDtypes": ["uint8"],
            },
            suggestions=["Convert the external binary mask to uint8 ({0, 1}) before uploading."],
        )

    rx, ry, rz = dims_xyz
    if mask_format == "raw-u8":
        required_bytes = rx * ry * rz
    elif mask_format == "packed-lsb":
        required_bytes = rz * ry * ((rx + 7) // 8)
    else:
        raise AlgorithmGatewayError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported mask format '{mask_format}'.",
            details={"reason": "UNSUPPORTED_MASK_FORMAT", "format": mask_format},
        )

    raw_bytes = upload_path.read_bytes()
    measured_len = len(raw_bytes)
    measured_sha = _sha256_hex(raw_bytes)

    _assert_not_executable_upload(file_name, raw_bytes[:512])

    if measured_len != expected_byte_length or measured_sha != expected_sha256:
        raise AlgorithmGatewayError(
            "CORRUPT_ASSET",
            "Staged upload file failed integrity verification against Core-measured digest.",
            details={
                "reason": "UPLOAD_DIGEST_MISMATCH",
                "expectedByteLength": int(expected_byte_length),
                "measuredByteLength": int(measured_len),
                "expectedSha256": expected_sha256,
                "measuredSha256": measured_sha,
            },
        )

    if measured_len != required_bytes:
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            (
                f"Uploaded {mask_format} mask byte length ({measured_len}) does not match "
                f"declared dimensionsXYZ [{rx}, {ry}, {rz}] (expected {required_bytes} bytes)."
            ),
            details={
                "reason": "MASK_BYTE_LENGTH_MISMATCH",
                "format": mask_format,
                "dimensionsXYZ": [rx, ry, rz],
                "expectedByteLength": int(required_bytes),
                "actualByteLength": int(measured_len),
            },
        )

    if mask_format == "raw-u8":
        arr = np.frombuffer(raw_bytes, dtype=np.uint8).reshape((rz, ry, rx))
        invalid_mask = arr > 1
        if bool(invalid_mask.any()):
            invalid_vals = arr[invalid_mask]
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                (
                    f"Uploaded binary mask contains {int(invalid_vals.size)} non-binary voxel(s) "
                    f"(min={int(invalid_vals.min())}, max={int(invalid_vals.max())}); only {{0, 1}} values are permitted."
                ),
                details={
                    "reason": "NON_BINARY_MASK_VALUES",
                    "invalidValueCount": int(invalid_vals.size),
                    "minInvalidValue": int(invalid_vals.min()),
                    "maxInvalidValue": int(invalid_vals.max()),
                },
                suggestions=[
                    "Threshold/binarize the external algorithm output strictly into {0, 1} uint8 values before upload."
                ],
            )
        return arr.copy(), measured_sha, measured_len

    # packed-lsb
    row_stride = (rx + 7) // 8
    packed = np.frombuffer(raw_bytes, dtype=np.uint8).reshape((rz, ry, row_stride))
    unpacked = np.unpackbits(packed, axis=2, count=rx, bitorder="little")
    return np.ascontiguousarray(unpacked, dtype=np.uint8), measured_sha, measured_len


def _stage_segment_from_mask_bbox(
    mask_u8_bbox: np.ndarray,
    bbox_origin_xyz: tuple[int, int, int],
    *,
    reference_grid: dict[str, Any],
    voxel_volume_mm3: float,
    segment_id: str,
    segment_number: int,
    segment_label: str,
    category: dict[str, Any] | None,
    prop_type: dict[str, Any] | None,
    output_dir: pathlib.Path,
    staged_file_name: str,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Encode a tight or bounded uint8 {0, 1} ZYX array into a verified D05 Zstd checkpoint."""
    nx, ny, nz = (int(v) for v in reference_grid["dimensionsXYZ"])
    bx0, by0, bz0 = bbox_origin_xyz
    safe_label = sanitize_public_text(segment_label, f"Segment_{segment_number}")

    mask_bool = mask_u8_bbox != 0
    z_local_occ = np.flatnonzero(mask_bool.any(axis=(1, 2)))

    if z_local_occ.size == 0:
        empty_tok = _empty_slice_token(nx, ny)
        empty_slices = [empty_tok] * nz
        empty_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        manifest: dict[str, Any] = {
            "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
            "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
            "codec": DEFAULT_MASK_CODEC,
            "compressionLevel": DEFAULT_MASK_COMPRESSION_LEVEL,
            "chunkDepthZ": DEFAULT_MASK_CHUNK_DEPTH_Z,
            "segmentNumber": int(segment_number),
            "segmentLabel": safe_label,
            "referenceGrid": reference_grid,
            "empty": True,
            "bboxXYZ": None,
            "localDimsXYZ": [0, 0, 0],
            "rowStrideBytes": 0,
            "voxelCount": 0,
            "logicalMaskSha256": empty_sha,
            "payloadByteLength": 0,
            "indexByteLength": 0,
            "chunks": [],
        }
        obj_digest = compute_object_digest_sha256(
            regular_grid=reference_grid,
            segment_id=segment_id,
            segment_number=segment_number,
            label=safe_label,
            category=category,
            prop_type=prop_type,
            slice_digests=empty_slices,
        )
        return {
            "segmentId": segment_id,
            "segmentNumber": int(segment_number),
            "label": safe_label,
            "voxelCount": 0,
            "volumeMm3": 0.0,
            "volumeMl": 0.0,
            "bboxIjk": None,
            "nonEmptySlices": [],
            "nonEmptySliceCount": 0,
            "sliceDigestsSha256": empty_slices,
            "logicalMaskSha256": empty_sha,
            "objectDigestSha256": obj_digest,
            "checkpointManifest": manifest,
            "stagedCheckpointFileName": None,
            "stagedCheckpointSha256": None,
            "stagedCheckpointByteLength": 0,
        }

    lz0 = int(z_local_occ[0])
    lz1 = int(z_local_occ[-1]) + 1
    y_local_occ = np.flatnonzero(mask_bool[lz0:lz1].any(axis=(0, 2)))
    x_local_occ = np.flatnonzero(mask_bool[lz0:lz1].any(axis=(0, 1)))
    ly0, ly1 = int(y_local_occ[0]), int(y_local_occ[-1]) + 1
    lx0, lx1 = int(x_local_occ[0]), int(x_local_occ[-1]) + 1

    tight = np.ascontiguousarray(mask_u8_bbox[lz0:lz1, ly0:ly1, lx0:lx1], dtype=np.uint8)
    x0, x1 = bx0 + lx0, bx0 + lx1
    y0, y1 = by0 + ly0, by0 + ly1
    z0, z1 = bz0 + lz0, bz0 + lz1
    tx, ty, tz = x1 - x0, y1 - y0, z1 - z0
    voxel_count = int(np.count_nonzero(tight))

    empty_tok = _empty_slice_token(nx, ny)
    slice_digests: list[str] = [empty_tok] * nz
    non_empty_slices: list[int] = []
    full_slice_buf = np.zeros((ny, nx), dtype=np.uint8)
    for dz in range(tz):
        if is_cancelled is not None and (dz & 7) == 0 and is_cancelled():
            raise AlgorithmGatewayError(
                "CANCELLED",
                "External algorithm mask staging cancelled by Core.",
                retryable=False,
            )
        sl = tight[dz]
        if bool(sl.any()):
            gz = z0 + dz
            non_empty_slices.append(gz)
            full_slice_buf.fill(0)
            full_slice_buf[y0:y1, x0:x1] = sl
            slice_digests[gz] = compute_canonical_slice_digest(full_slice_buf)

    logical_sha = _logical_sha_from_slice_digests(nx, ny, nz, slice_digests)

    packed = np.packbits(tight, axis=2, bitorder="little")
    row_stride = int(packed.shape[2])
    cctx = zstd.ZstdCompressor(level=DEFAULT_MASK_COMPRESSION_LEVEL)
    chunks_meta: list[dict[str, Any]] = []
    compressed_parts: list[bytes] = []
    byte_offset = 0
    chunk_index = 0
    for cz0 in range(0, tz, DEFAULT_MASK_CHUNK_DEPTH_Z):
        if is_cancelled is not None and is_cancelled():
            raise AlgorithmGatewayError(
                "CANCELLED",
                "External algorithm mask compression cancelled by Core.",
                retryable=False,
            )
        cz1 = min(tz, cz0 + DEFAULT_MASK_CHUNK_DEPTH_Z)
        raw_chunk = np.ascontiguousarray(packed[cz0:cz1]).tobytes(order="C")
        comp_chunk = cctx.compress(raw_chunk)
        chunks_meta.append(
            {
                "chunkIndex": chunk_index,
                "localZStart": cz0,
                "localZEnd": cz1,
                "globalZStart": z0 + cz0,
                "globalZEnd": z0 + cz1,
                "depth": cz1 - cz0,
                "byteOffset": byte_offset,
                "compressedByteLength": len(comp_chunk),
                "uncompressedByteLength": len(raw_chunk),
                "compressedSha256": _sha256_hex(comp_chunk),
                "uncompressedSha256": _sha256_hex(raw_chunk),
            }
        )
        compressed_parts.append(comp_chunk)
        byte_offset += len(comp_chunk)
        chunk_index += 1

    payload_bytes = b"".join(compressed_parts)
    ckpt_sha = _sha256_hex(payload_bytes)
    ckpt_path = output_dir / staged_file_name
    _atomic_write_bytes(ckpt_path, payload_bytes)

    manifest = {
        "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
        "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
        "codec": DEFAULT_MASK_CODEC,
        "compressionLevel": DEFAULT_MASK_COMPRESSION_LEVEL,
        "chunkDepthZ": DEFAULT_MASK_CHUNK_DEPTH_Z,
        "segmentNumber": int(segment_number),
        "segmentLabel": safe_label,
        "referenceGrid": reference_grid,
        "empty": False,
        "bboxXYZ": [x0, x1, y0, y1, z0, z1],
        "localDimsXYZ": [tx, ty, tz],
        "rowStrideBytes": row_stride,
        "voxelCount": voxel_count,
        "logicalMaskSha256": logical_sha,
        "payloadByteLength": len(payload_bytes),
        "indexByteLength": 0,
        "chunks": chunks_meta,
    }
    manifest["indexByteLength"] = len(
        json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )

    volume_mm3 = _round_volume(voxel_count * voxel_volume_mm3)
    volume_ml = _round_volume((voxel_count * voxel_volume_mm3) / 1000.0)
    obj_digest = compute_object_digest_sha256(
        regular_grid=reference_grid,
        segment_id=segment_id,
        segment_number=segment_number,
        label=safe_label,
        category=category,
        prop_type=prop_type,
        slice_digests=slice_digests,
    )

    return {
        "segmentId": segment_id,
        "segmentNumber": int(segment_number),
        "label": safe_label,
        "voxelCount": voxel_count,
        "volumeMm3": volume_mm3,
        "volumeMl": volume_ml,
        "bboxIjk": [x0, x1, y0, y1, z0, z1],
        "nonEmptySlices": non_empty_slices,
        "nonEmptySliceCount": len(non_empty_slices),
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_sha,
        "objectDigestSha256": obj_digest,
        "checkpointManifest": manifest,
        "stagedCheckpointFileName": staged_file_name,
        "stagedCheckpointSha256": ckpt_sha,
        "stagedCheckpointByteLength": len(payload_bytes),
    }


def _compute_pairwise_overlaps_for_updated_segment(
    *,
    updated_seg: dict[str, Any],
    updated_mask_bbox: np.ndarray,
    updated_origin_xyz: tuple[int, int, int],
    other_segments: list[dict[str, Any]],
    preserved_overlaps: list[dict[str, Any]],
    allowed_input_root: Any,
    voxel_volume_mm3: float,
) -> list[dict[str, Any]]:
    """Compute exact overlap entries involving updated_seg and preserve untouched pairs."""
    target_id = str(updated_seg["segmentId"])
    target_num = int(updated_seg["segmentNumber"])
    target_label = str(updated_seg["label"])
    target_cnt = int(updated_seg["voxelCount"])
    target_bbox = updated_seg["bboxIjk"]
    ux0, uy0, uz0 = updated_origin_xyz

    # Keep untouched overlap entries between other segments
    out: list[dict[str, Any]] = [
        entry
        for entry in preserved_overlaps
        if target_id not in entry.get("segmentIds", [])
    ]

    for other in other_segments:
        other_id = str(other["segmentId"])
        if other_id == target_id:
            continue
        other_num = int(other["segmentNumber"])
        other_label = str(other["label"])
        other_cnt = int(other["voxelCount"])
        other_bbox = other.get("bboxIjk")

        ov_count = 0
        if target_bbox is not None and other_bbox is not None:
            ix0 = max(int(target_bbox[0]), int(other_bbox[0]))
            ix1 = min(int(target_bbox[1]), int(other_bbox[1]))
            iy0 = max(int(target_bbox[2]), int(other_bbox[2]))
            iy1 = min(int(target_bbox[3]), int(other_bbox[3]))
            iz0 = max(int(target_bbox[4]), int(other_bbox[4]))
            iz1 = min(int(target_bbox[5]), int(other_bbox[5]))
            if ix0 < ix1 and iy0 < iy1 and iz0 < iz1:
                other_ckpt_raw = other.get("checkpointPayloadPath")
                other_ckpt_path: pathlib.Path | None = None
                if other_ckpt_raw is not None:
                    other_ckpt_path = _resolve_path_or_raise(
                        other_ckpt_raw,
                        field_name="otherDraftSegments.checkpointPayloadPath",
                        allowed_root=allowed_input_root,
                        must_exist=True,
                    )
                other_crop = _read_checkpoint_roi_u8(
                    other["checkpointManifest"],
                    other_ckpt_path,
                    (ix0, ix1, iy0, iy1, iz0, iz1),
                )
                target_crop = updated_mask_bbox[
                    (iz0 - uz0) : (iz1 - uz0),
                    (iy0 - uy0) : (iy1 - uy0),
                    (ix0 - ux0) : (ix1 - ux0),
                ]
                ov_count = int(np.count_nonzero((target_crop != 0) & (other_crop != 0)))

        if ov_count > 0:
            # Stable canonical ordering by segmentNumber then segmentId
            if (other_num, other_id) < (target_num, target_id):
                pair_ids = [other_id, target_id]
                pair_nums = [other_num, target_num]
                pair_labels = [other_label, target_label]
                rel = _classify_overlap_relation(ov_count, other_cnt, target_cnt)
            else:
                pair_ids = [target_id, other_id]
                pair_nums = [target_num, other_num]
                pair_labels = [target_label, other_label]
                rel = _classify_overlap_relation(ov_count, target_cnt, other_cnt)
            out.append(
                {
                    "segmentIds": pair_ids,
                    "segmentNumbers": pair_nums,
                    "segmentLabels": pair_labels,
                    "overlapVoxelCount": ov_count,
                    "overlapVolumeMm3": _round_volume(ov_count * voxel_volume_mm3),
                    "overlapVolumeMl": _round_volume(
                        (ov_count * voxel_volume_mm3) / 1000.0
                    ),
                    "relation": rel,
                }
            )

    out.sort(key=lambda e: (e["segmentNumbers"][0], e["segmentNumbers"][1], e["segmentIds"][0], e["segmentIds"][1]))
    return out


def run_algorithm_apply_mask_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Verify an externally uploaded binary mask, check ROI bounds, and stage D05 checkpoint."""
    if not isinstance(raw_payload, dict):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "algorithm.applyMask payload must be a JSON object.",
        )

    result_type = str(raw_payload.get("resultType", ""))
    if result_type not in ("local-mask-draft", "derived-segmentation"):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            f"Unsupported mask resultType '{result_type}'.",
        )

    validated_grid, _mat, _det, voxel_vol_mm3 = _validate_grid_or_raise(
        raw_payload.get("targetGrid")
    )
    nx, ny, nz = (int(v) for v in validated_grid["dimensionsXYZ"])

    dims_raw = raw_payload.get("dimensionsXYZ")
    offset_raw = raw_payload.get("offsetIjk", [0, 0, 0])
    if (
        not isinstance(dims_raw, list)
        or len(dims_raw) != 3
        or not all(_is_strict_int(v) and int(v) >= 1 for v in dims_raw)
    ):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "dimensionsXYZ must be 3 positive integers [rx, ry, rz].",
            details={"field": "dimensionsXYZ"},
        )
    if (
        not isinstance(offset_raw, list)
        or len(offset_raw) != 3
        or not all(_is_strict_int(v) and int(v) >= 0 for v in offset_raw)
    ):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "offsetIjk must be 3 non-negative integers [x0, y0, z0].",
            details={"field": "offsetIjk"},
        )

    rx, ry, rz = (int(v) for v in dims_raw)
    ox, oy, oz = (int(v) for v in offset_raw)
    sub_roi = (ox, ox + rx, oy, oy + ry, oz, oz + rz)
    if ox + rx > nx or oy + ry > ny or oz + rz > nz:
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            (
                f"Submitted mask region [{ox}..{ox + rx}, {oy}..{oy + ry}, {oz}..{oz + rz}] "
                f"exceeds targetGrid dimensions [{nx}, {ny}, {nz}]."
            ),
            details={
                "reason": "OUT_OF_GRID_BOUNDS",
                "submittedRoiIjk": list(sub_roi),
                "dimensionsXYZ": [nx, ny, nz],
            },
        )

    auth_roi_raw = raw_payload.get("authorizedRoiIjk")
    auth_roi: tuple[int, int, int, int, int, int] | None = None
    if auth_roi_raw is not None:
        auth_roi = _validate_roi_within_grid(
            auth_roi_raw, (nx, ny, nz), field_name="authorizedRoiIjk"
        )

    allowed_output_root = raw_payload.get("allowedOutputRoot") or raw_payload.get("allowedRoot")
    allowed_input_root = raw_payload.get("allowedInputRoot") or raw_payload.get("allowedRoot")
    allowed_upload_root = raw_payload.get("allowedUploadRoot") or raw_payload.get("allowedRoot")

    output_dir = _resolve_path_or_raise(
        raw_payload.get("outputDir"),
        field_name="outputDir",
        allowed_root=allowed_output_root,
        must_exist=False,
    )
    output_dir.mkdir(parents=True, exist_ok=True)

    upload_path = _resolve_path_or_raise(
        raw_payload.get("stagedUploadFilePath"),
        field_name="stagedUploadFilePath",
        allowed_root=allowed_upload_root,
        must_exist=True,
    )

    existing_seg = raw_payload.get("existingTargetSegment")
    old_bbox: tuple[int, int, int, int, int, int] | None = None
    if isinstance(existing_seg, dict):
        em = existing_seg.get("checkpointManifest")
        if isinstance(em, dict) and not em.get("empty", False):
            eb = em.get("bboxXYZ")
            if isinstance(eb, list) and len(eb) == 6:
                old_bbox = (
                    int(eb[0]),
                    int(eb[1]),
                    int(eb[2]),
                    int(eb[3]),
                    int(eb[4]),
                    int(eb[5]),
                )

    # Union bounding box covering existing target segment and submitted local mask
    if old_bbox is not None:
        ux0 = min(old_bbox[0], sub_roi[0])
        ux1 = max(old_bbox[1], sub_roi[1])
        uy0 = min(old_bbox[2], sub_roi[2])
        uy1 = max(old_bbox[3], sub_roi[3])
        uz0 = min(old_bbox[4], sub_roi[4])
        uz1 = max(old_bbox[5], sub_roi[5])
    else:
        ux0, ux1, uy0, uy1, uz0, uz1 = sub_roi

    union_voxels = (ux1 - ux0) * (uy1 - uy0) * (uz1 - uz0)
    sub_voxels = rx * ry * rz
    est_bytes = max(4096, union_voxels * 2 + sub_voxels * 2 + nx * ny)
    _check_memory_budget_or_raise(
        est_bytes,
        raw_payload.get("limits"),
        context_label="algorithm.applyMask",
        extra_details={
            "submittedDimensionsXYZ": [rx, ry, rz],
            "unionDimensionsXYZ": [ux1 - ux0, uy1 - uy0, uz1 - uz0],
        },
    )

    if emit_progress is not None:
        emit_progress(15, "validating", "Validating uploaded external binary mask.")

    if is_cancelled is not None and is_cancelled():
        raise AlgorithmGatewayError("CANCELLED", "Job cancelled before decoding upload.")

    try:
        sub_mask_u8, measured_sha, measured_len = _decode_uploaded_binary_mask(
            upload_path,
            file_name=str(raw_payload.get("uploadFileName", "upload.bin")),
            expected_sha256=str(raw_payload.get("expectedUploadSha256", "")),
            expected_byte_length=int(raw_payload.get("expectedUploadByteLength", 0)),
            mask_format=str(raw_payload.get("maskFormat", "raw-u8")),
            mask_dtype=str(raw_payload.get("maskDtype", "")),
            dims_xyz=(rx, ry, rz),
        )

        # Decode existing target segment ONLY inside the union bbox
        if isinstance(existing_seg, dict):
            existing_manifest = existing_seg["checkpointManifest"]
            existing_ckpt_raw = existing_seg.get("checkpointPayloadPath")
            existing_ckpt_path: pathlib.Path | None = None
            if existing_ckpt_raw is not None:
                existing_ckpt_path = _resolve_path_or_raise(
                    existing_ckpt_raw,
                    field_name="existingTargetSegment.checkpointPayloadPath",
                    allowed_root=allowed_input_root,
                    must_exist=True,
                )
            old_union = _read_checkpoint_roi_u8(
                existing_manifest,
                existing_ckpt_path,
                (ux0, ux1, uy0, uy1, uz0, uz1),
            )
        else:
            old_union = np.zeros((uz1 - uz0, uy1 - uy0, ux1 - ux0), dtype=np.uint8)

        before_voxel_count = int(np.count_nonzero(old_union))

        # Construct candidate mask on union bbox: preserve outside submitted ROI, replace inside submitted ROI
        new_union = old_union.copy()
        sx0, sx1 = ox - ux0, ox + rx - ux0
        sy0, sy1 = oy - uy0, oy + ry - uy0
        sz0, sz1 = oz - uz0, oz + rz - uz0
        new_union[sz0:sz1, sy0:sy1, sx0:sx1] = sub_mask_u8

        # Compute exact voxel delta on the submitted ROI
        old_sub = old_union[sz0:sz1, sy0:sy1, sx0:sx1]
        added_mask = (old_sub == 0) & (sub_mask_u8 != 0)
        removed_mask = (old_sub != 0) & (sub_mask_u8 == 0)
        changed_mask = added_mask | removed_mask

        added_count = int(np.count_nonzero(added_mask))
        removed_count = int(np.count_nonzero(removed_mask))
        changed_count = added_count + removed_count
        net_delta = added_count - removed_count

        actual_changed_bbox: list[int] | None = None
        changed_slices: list[int] = []
        if changed_count > 0:
            cz = np.flatnonzero(changed_mask.any(axis=(1, 2)))
            cy = np.flatnonzero(changed_mask.any(axis=(0, 2)))
            cx = np.flatnonzero(changed_mask.any(axis=(0, 1)))
            actual_changed_bbox = [
                int(ox + cx[0]),
                int(ox + cx[-1] + 1),
                int(oy + cy[0]),
                int(oy + cy[-1] + 1),
                int(oz + cz[0]),
                int(oz + cz[-1] + 1),
            ]
            changed_slices = [int(oz + z) for z in cz.tolist()]

        # CRITICAL AC2 / AC3 check: reject ANY modification (or derived foreground) outside authorizedRoiIjk!
        out_of_roi_count = 0
        if auth_roi is not None:
            ax0, ax1, ay0, ay1, az0, az1 = auth_roi
            check_mask = (
                changed_mask
                if result_type == "local-mask-draft"
                else (sub_mask_u8 != 0)
            )
            # Build in-ROI boolean slice inside local sub_mask coordinates
            in_roi = np.zeros_like(check_mask, dtype=np.bool_)
            ix0 = max(0, ax0 - ox)
            ix1 = min(rx, ax1 - ox)
            iy0 = max(0, ay0 - oy)
            iy1 = min(ry, ay1 - oy)
            iz0 = max(0, az0 - oz)
            iz1 = min(rz, az1 - oz)
            if ix0 < ix1 and iy0 < iy1 and iz0 < iz1:
                in_roi[iz0:iz1, iy0:iy1, ix0:ix1] = True

            outside_hits = check_mask & (~in_roi)
            out_of_roi_count = int(np.count_nonzero(outside_hits))
            if out_of_roi_count > 0:
                hit_coords = np.argwhere(outside_hits)[:8]
                sample_voxels_ijk = [
                    [int(ox + c[2]), int(oy + c[1]), int(oz + c[0])]
                    for c in hit_coords
                ]
                raise AlgorithmGatewayError(
                    "PERMISSION_DENIED",
                    (
                        f"External algorithm output modifies {out_of_roi_count} voxel(s) outside "
                        f"authorized ROI [{ax0}, {ax1}, {ay0}, {ay1}, {az0}, {az1}]; entire submission rejected atomically."
                    ),
                    details={
                        "reason": "OUT_OF_ROI_BOUNDS",
                        "outOfRoiChangedVoxelCount": out_of_roi_count,
                        "authorizedRoiIjk": [ax0, ax1, ay0, ay1, az0, az1],
                        "submittedRoiIjk": list(sub_roi),
                        "actualChangedBboxIjk": actual_changed_bbox,
                        "outOfRoiSampleVoxelsIjk": sample_voxels_ijk,
                    },
                    suggestions=[
                        "Restrict external algorithm voxel edits strictly to authorizedRoiIjk and resubmit."
                    ],
                )

        if emit_progress is not None:
            emit_progress(55, "encoding", "Encoding verified binary mask into D05 Zstd checkpoint.")

        if is_cancelled is not None and is_cancelled():
            raise AlgorithmGatewayError("CANCELLED", "Job cancelled before staging checkpoint.")

        target_seg_id = str(raw_payload["targetSegmentId"])
        target_seg_num = int(raw_payload["targetSegmentNumber"])
        target_seg_label = str(raw_payload["targetSegmentLabel"])
        category = raw_payload.get("segmentedPropertyCategory")
        prop_type = raw_payload.get("segmentedPropertyType")

        staged_file_name = f"alg-mask-{target_seg_id}.ckpt.zst"
        staged_seg = _stage_segment_from_mask_bbox(
            new_union,
            (ux0, uy0, uz0),
            reference_grid=validated_grid,
            voxel_volume_mm3=voxel_vol_mm3,
            segment_id=target_seg_id,
            segment_number=target_seg_num,
            segment_label=target_seg_label,
            category=category if isinstance(category, dict) else None,
            prop_type=prop_type if isinstance(prop_type, dict) else None,
            output_dir=output_dir,
            staged_file_name=staged_file_name,
            is_cancelled=is_cancelled,
        )

        if emit_progress is not None:
            emit_progress(85, "overlaps", "Computing exact pairwise overlap summary.")

        other_segments_raw = raw_payload.get("otherDraftSegments") or []
        preserved_overlaps_raw = raw_payload.get("preservedOverlapSummary") or []
        overlap_summary = _compute_pairwise_overlaps_for_updated_segment(
            updated_seg=staged_seg,
            updated_mask_bbox=new_union,
            updated_origin_xyz=(ux0, uy0, uz0),
            other_segments=list(other_segments_raw),
            preserved_overlaps=list(preserved_overlaps_raw),
            allowed_input_root=allowed_input_root,
            voxel_volume_mm3=voxel_vol_mm3,
        )

        after_voxel_count = int(staged_seg["voxelCount"])
        delta = {
            "segmentId": target_seg_id,
            "segmentNumber": target_seg_num,
            "label": staged_seg["label"],
            "beforeVoxelCount": before_voxel_count,
            "afterVoxelCount": after_voxel_count,
            "addedVoxelCount": added_count,
            "removedVoxelCount": removed_count,
            "changedVoxelCount": changed_count,
            "netDeltaVoxels": net_delta,
            "beforeVolumeMm3": _round_volume(before_voxel_count * voxel_vol_mm3),
            "afterVolumeMm3": float(staged_seg["volumeMm3"]),
            "afterVolumeMl": float(staged_seg["volumeMl"]),
            "actualChangedBboxIjk": actual_changed_bbox,
            "changedSlices": changed_slices,
            "outOfRoiChangedVoxelCount": 0,
            "logicalMaskSha256": staged_seg["logicalMaskSha256"],
            "objectDigestSha256": staged_seg["objectDigestSha256"],
            "isNoOp": changed_count == 0,
        }

        if emit_progress is not None:
            emit_progress(100, "staged", "Verified external mask staged for atomic publish.")
        if emit_stderr is not None:
            emit_stderr(
                f"[spatial-worker] algorithm.applyMask segment={target_seg_id} added={added_count} removed={removed_count} outOfRoi=0"
            )

        return {
            "schemaVersion": SCHEMA_VERSION,
            "measuredUploadSha256": measured_sha,
            "measuredUploadByteLength": measured_len,
            "stagedSegment": staged_seg,
            "delta": delta,
            "overlapSummary": overlap_summary,
        }
    except Exception:
        cleanup_staging_temp_files(output_dir)
        raise


def _compute_pairwise_overlaps_for_mask_set(
    *,
    entries: list[tuple[dict[str, Any], np.ndarray | None, tuple[int, int, int]]],
    voxel_volume_mm3: float,
) -> list[dict[str, Any]]:
    """Compute exact pairwise overlap entries across all non-empty segments in a multi-segment set."""
    out: list[dict[str, Any]] = []
    n = len(entries)
    for i in range(n):
        seg_a, mask_a, orig_a = entries[i]
        bbox_a = seg_a.get("bboxIjk")
        cnt_a = int(seg_a["voxelCount"])
        if mask_a is None or bbox_a is None or cnt_a <= 0:
            continue
        ax0, ay0, az0 = orig_a
        for j in range(i + 1, n):
            seg_b, mask_b, orig_b = entries[j]
            bbox_b = seg_b.get("bboxIjk")
            cnt_b = int(seg_b["voxelCount"])
            if mask_b is None or bbox_b is None or cnt_b <= 0:
                continue
            bx0, by0, bz0 = orig_b
            ix0 = max(int(bbox_a[0]), int(bbox_b[0]))
            ix1 = min(int(bbox_a[1]), int(bbox_b[1]))
            iy0 = max(int(bbox_a[2]), int(bbox_b[2]))
            iy1 = min(int(bbox_a[3]), int(bbox_b[3]))
            iz0 = max(int(bbox_a[4]), int(bbox_b[4]))
            iz1 = min(int(bbox_a[5]), int(bbox_b[5]))
            if ix0 >= ix1 or iy0 >= iy1 or iz0 >= iz1:
                continue
            crop_a = mask_a[
                (iz0 - az0) : (iz1 - az0),
                (iy0 - ay0) : (iy1 - ay0),
                (ix0 - ax0) : (ix1 - ax0),
            ]
            crop_b = mask_b[
                (iz0 - bz0) : (iz1 - bz0),
                (iy0 - by0) : (iy1 - by0),
                (ix0 - bx0) : (ix1 - bx0),
            ]
            ov_count = int(np.count_nonzero((crop_a != 0) & (crop_b != 0)))
            if ov_count <= 0:
                continue
            id_a, num_a, label_a = str(seg_a["segmentId"]), int(seg_a["segmentNumber"]), str(seg_a["label"])
            id_b, num_b, label_b = str(seg_b["segmentId"]), int(seg_b["segmentNumber"]), str(seg_b["label"])
            if (num_a, id_a) <= (num_b, id_b):
                pair_ids = [id_a, id_b]
                pair_nums = [num_a, num_b]
                pair_labels = [label_a, label_b]
                rel = _classify_overlap_relation(ov_count, cnt_a, cnt_b)
            else:
                pair_ids = [id_b, id_a]
                pair_nums = [num_b, num_a]
                pair_labels = [label_b, label_a]
                rel = _classify_overlap_relation(ov_count, cnt_b, cnt_a)
            out.append(
                {
                    "segmentIds": pair_ids,
                    "segmentNumbers": pair_nums,
                    "segmentLabels": pair_labels,
                    "overlapVoxelCount": ov_count,
                    "overlapVolumeMm3": _round_volume(ov_count * voxel_volume_mm3),
                    "overlapVolumeMl": _round_volume((ov_count * voxel_volume_mm3) / 1000.0),
                    "relation": rel,
                }
            )
    out.sort(key=lambda e: (e["segmentNumbers"][0], e["segmentNumbers"][1], e["segmentIds"][0], e["segmentIds"][1]))
    return out


def run_algorithm_apply_mask_set_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Verify and atomically stage 1..64 external binary masks (including legal 0-voxel empty predictions)."""
    if not isinstance(raw_payload, dict):
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "algorithm.applyMaskSet payload must be a JSON object.",
        )

    validated_grid, _mat, _det, voxel_vol_mm3 = _validate_grid_or_raise(
        raw_payload.get("targetGrid")
    )
    nx, ny, nz = (int(v) for v in validated_grid["dimensionsXYZ"])

    raw_segments = raw_payload.get("segments")
    if not isinstance(raw_segments, list) or len(raw_segments) < 1 or len(raw_segments) > 64:
        raise AlgorithmGatewayError(
            "INVALID_ARGUMENT",
            "algorithm.applyMaskSet requires between 1 and 64 segment entries.",
            details={"field": "segments"},
        )

    auth_roi_raw = raw_payload.get("authorizedRoiIjk")
    auth_roi: tuple[int, int, int, int, int, int] | None = None
    if auth_roi_raw is not None:
        auth_roi = _validate_roi_within_grid(
            auth_roi_raw, (nx, ny, nz), field_name="authorizedRoiIjk"
        )

    allowed_output_root = raw_payload.get("allowedOutputRoot") or raw_payload.get("allowedRoot")
    default_allowed_upload_root = raw_payload.get("allowedUploadRoot") or raw_payload.get("allowedRoot")

    output_dir = _resolve_path_or_raise(
        raw_payload.get("outputDir"),
        field_name="outputDir",
        allowed_root=allowed_output_root,
        must_exist=False,
    )
    output_dir.mkdir(parents=True, exist_ok=True)

    # Validate segment uniqueness and estimate bounded memory before decoding
    seen_ids: set[str] = set()
    seen_nums: set[int] = set()
    total_est_bytes = 4096 + nx * ny
    for entry in raw_segments:
        if not isinstance(entry, dict):
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                "Each segment entry in algorithm.applyMaskSet must be an object.",
            )
        seg_id = str(entry.get("targetSegmentId", "")).strip()
        seg_num = int(entry.get("targetSegmentNumber", 0))
        if not seg_id or seg_num < 1:
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                "Each segment entry requires targetSegmentId and positive targetSegmentNumber.",
            )
        if seg_id in seen_ids:
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                f"Duplicate targetSegmentId '{seg_id}' in algorithm.applyMaskSet.",
            )
        if seg_num in seen_nums:
            raise AlgorithmGatewayError(
                "INVALID_ARGUMENT",
                f"Duplicate targetSegmentNumber {seg_num} in algorithm.applyMaskSet.",
            )
        seen_ids.add(seg_id)
        seen_nums.add(seg_num)
        dims = entry.get("dimensionsXYZ")
        if dims is not None:
            if not isinstance(dims, list) or len(dims) != 3 or not all(_is_strict_int(v) and int(v) >= 1 for v in dims):
                raise AlgorithmGatewayError(
                    "INVALID_ARGUMENT",
                    f"Segment '{seg_id}' dimensionsXYZ must be 3 positive integers.",
                )
            total_est_bytes += int(dims[0]) * int(dims[1]) * int(dims[2]) * 2

    _check_memory_budget_or_raise(
        total_est_bytes,
        raw_payload.get("limits"),
        context_label="algorithm.applyMaskSet",
        extra_details={"segmentCount": len(raw_segments)},
    )

    if emit_progress is not None:
        emit_progress(10, "validating", f"Validating {len(raw_segments)} external segment mask(s).")

    staged_segments: list[dict[str, Any]] = []
    deltas: list[dict[str, Any]] = []
    overlap_entries: list[tuple[dict[str, Any], np.ndarray | None, tuple[int, int, int]]] = []
    upload_digests: list[dict[str, Any]] = []
    total_upload_bytes = 0

    try:
        for idx, entry in enumerate(raw_segments):
            if is_cancelled is not None and is_cancelled():
                raise AlgorithmGatewayError("CANCELLED", "Job cancelled during multi-segment mask staging.")

            seg_id = str(entry["targetSegmentId"])
            seg_num = int(entry["targetSegmentNumber"])
            seg_label = str(entry.get("targetSegmentLabel") or seg_id)
            is_declared_empty = bool(entry.get("empty", False))
            raw_upload_path = entry.get("stagedUploadFilePath")

            if is_declared_empty and not raw_upload_path:
                # Legal 0-voxel empty prediction with zero uploaded bytes
                empty_mask = np.zeros((1, 1, 1), dtype=np.uint8)
                staged_seg = _stage_segment_from_mask_bbox(
                    empty_mask,
                    (0, 0, 0),
                    reference_grid=validated_grid,
                    voxel_volume_mm3=voxel_vol_mm3,
                    segment_id=seg_id,
                    segment_number=seg_num,
                    segment_label=seg_label,
                    category=None,
                    prop_type=None,
                    output_dir=output_dir,
                    staged_file_name=f"alg-mask-{seg_id}.ckpt.zst",
                    is_cancelled=is_cancelled,
                )
                delta = {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": staged_seg["label"],
                    "beforeVoxelCount": 0,
                    "afterVoxelCount": 0,
                    "addedVoxelCount": 0,
                    "removedVoxelCount": 0,
                    "changedVoxelCount": 0,
                    "netDeltaVoxels": 0,
                    "beforeVolumeMm3": 0.0,
                    "afterVolumeMm3": 0.0,
                    "afterVolumeMl": 0.0,
                    "actualChangedBboxIjk": None,
                    "changedSlices": [],
                    "outOfRoiChangedVoxelCount": 0,
                    "logicalMaskSha256": staged_seg["logicalMaskSha256"],
                    "objectDigestSha256": staged_seg["objectDigestSha256"],
                    "isNoOp": True,
                }
                staged_segments.append(staged_seg)
                deltas.append(delta)
                overlap_entries.append((staged_seg, None, (0, 0, 0)))
                continue

            dims_raw = entry.get("dimensionsXYZ")
            offset_raw = entry.get("offsetIjk", [0, 0, 0])
            if (
                not isinstance(dims_raw, list)
                or len(dims_raw) != 3
                or not all(_is_strict_int(v) and int(v) >= 1 for v in dims_raw)
            ):
                raise AlgorithmGatewayError(
                    "INVALID_ARGUMENT",
                    f"Segment '{seg_id}' requires dimensionsXYZ when uploading mask bytes.",
                    details={"segmentId": seg_id, "field": "dimensionsXYZ"},
                )
            if (
                not isinstance(offset_raw, list)
                or len(offset_raw) != 3
                or not all(_is_strict_int(v) and int(v) >= 0 for v in offset_raw)
            ):
                raise AlgorithmGatewayError(
                    "INVALID_ARGUMENT",
                    f"Segment '{seg_id}' offsetIjk must be 3 non-negative integers.",
                    details={"segmentId": seg_id, "field": "offsetIjk"},
                )

            rx, ry, rz = (int(v) for v in dims_raw)
            ox, oy, oz = (int(v) for v in offset_raw)
            sub_roi = (ox, ox + rx, oy, oy + ry, oz, oz + rz)
            if ox + rx > nx or oy + ry > ny or oz + rz > nz:
                raise AlgorithmGatewayError(
                    "INVALID_ARGUMENT",
                    f"Segment '{seg_id}' region [{ox}..{ox + rx}, {oy}..{oy + ry}, {oz}..{oz + rz}] exceeds targetGrid [{nx}, {ny}, {nz}].",
                    details={
                        "reason": "OUT_OF_GRID_BOUNDS",
                        "segmentId": seg_id,
                        "submittedRoiIjk": list(sub_roi),
                        "dimensionsXYZ": [nx, ny, nz],
                    },
                )

            seg_upload_root = entry.get("allowedUploadRoot") or default_allowed_upload_root
            upload_path = _resolve_path_or_raise(
                raw_upload_path,
                field_name=f"segments[{idx}].stagedUploadFilePath",
                allowed_root=seg_upload_root,
                must_exist=True,
            )

            sub_mask_u8, measured_sha, measured_len = _decode_uploaded_binary_mask(
                upload_path,
                file_name=str(entry.get("uploadFileName") or f"{seg_id}.bin"),
                expected_sha256=str(entry.get("expectedUploadSha256") or ""),
                expected_byte_length=int(entry.get("expectedUploadByteLength") or 0),
                mask_format=str(entry.get("maskFormat") or "raw-u8"),
                mask_dtype=str(entry.get("maskDtype") or "uint8"),
                dims_xyz=(rx, ry, rz),
            )

            total_upload_bytes += measured_len
            upload_digests.append(
                {
                    "segmentId": seg_id,
                    "sha256": measured_sha,
                    "byteLength": measured_len,
                }
            )

            fg_mask = sub_mask_u8 != 0
            fg_count = int(np.count_nonzero(fg_mask))

            if is_declared_empty and fg_count > 0:
                raise AlgorithmGatewayError(
                    "INVALID_ARGUMENT",
                    f"Segment '{seg_id}' declared empty=true but uploaded mask contains {fg_count} foreground voxel(s).",
                    details={"reason": "EMPTY_FLAG_CONFLICT", "segmentId": seg_id, "voxelCount": fg_count},
                )

            if auth_roi is not None and fg_count > 0:
                ax0, ax1, ay0, ay1, az0, az1 = auth_roi
                in_roi = np.zeros_like(fg_mask, dtype=np.bool_)
                ix0 = max(0, ax0 - ox)
                ix1 = min(rx, ax1 - ox)
                iy0 = max(0, ay0 - oy)
                iy1 = min(ry, ay1 - oy)
                iz0 = max(0, az0 - oz)
                iz1 = min(rz, az1 - oz)
                if ix0 < ix1 and iy0 < iy1 and iz0 < iz1:
                    in_roi[iz0:iz1, iy0:iy1, ix0:ix1] = True
                outside_hits = fg_mask & (~in_roi)
                out_of_roi_count = int(np.count_nonzero(outside_hits))
                if out_of_roi_count > 0:
                    raise AlgorithmGatewayError(
                        "PERMISSION_DENIED",
                        f"Segment '{seg_id}' has {out_of_roi_count} foreground voxel(s) outside authorized ROI; entire multi-segment submission rejected atomically.",
                        details={
                            "reason": "OUT_OF_ROI_BOUNDS",
                            "segmentId": seg_id,
                            "outOfRoiChangedVoxelCount": out_of_roi_count,
                            "authorizedRoiIjk": [ax0, ax1, ay0, ay1, az0, az1],
                        },
                    )

            staged_seg = _stage_segment_from_mask_bbox(
                sub_mask_u8,
                (ox, oy, oz),
                reference_grid=validated_grid,
                voxel_volume_mm3=voxel_vol_mm3,
                segment_id=seg_id,
                segment_number=seg_num,
                segment_label=seg_label,
                category=None,
                prop_type=None,
                output_dir=output_dir,
                staged_file_name=f"alg-mask-{seg_id}.ckpt.zst",
                is_cancelled=is_cancelled,
            )

            actual_bbox = staged_seg["bboxIjk"]
            delta = {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": staged_seg["label"],
                "beforeVoxelCount": 0,
                "afterVoxelCount": int(staged_seg["voxelCount"]),
                "addedVoxelCount": int(staged_seg["voxelCount"]),
                "removedVoxelCount": 0,
                "changedVoxelCount": int(staged_seg["voxelCount"]),
                "netDeltaVoxels": int(staged_seg["voxelCount"]),
                "beforeVolumeMm3": 0.0,
                "afterVolumeMm3": float(staged_seg["volumeMm3"]),
                "afterVolumeMl": float(staged_seg["volumeMl"]),
                "actualChangedBboxIjk": actual_bbox,
                "changedSlices": list(staged_seg["nonEmptySlices"]),
                "outOfRoiChangedVoxelCount": 0,
                "logicalMaskSha256": staged_seg["logicalMaskSha256"],
                "objectDigestSha256": staged_seg["objectDigestSha256"],
                "isNoOp": int(staged_seg["voxelCount"]) == 0,
            }
            staged_segments.append(staged_seg)
            deltas.append(delta)
            overlap_entries.append((staged_seg, sub_mask_u8 if fg_count > 0 else None, (ox, oy, oz)))

            if emit_progress is not None:
                pct = 15 + int(65 * (idx + 1) / len(raw_segments))
                emit_progress(pct, "encoding", f"Staged segment {idx + 1}/{len(raw_segments)} ({seg_id}).")

        if emit_progress is not None:
            emit_progress(85, "overlaps", "Computing pairwise overlap statistics across non-empty segments.")

        overlap_summary = _compute_pairwise_overlaps_for_mask_set(
            entries=overlap_entries,
            voxel_volume_mm3=voxel_vol_mm3,
        )

        non_empty_count = sum(1 for s in staged_segments if int(s["voxelCount"]) > 0)
        if non_empty_count == 0:
            prediction_status = "empty"
        elif non_empty_count < len(staged_segments):
            prediction_status = "partial-empty"
        else:
            prediction_status = "ok"

        combined_upload_sha: str | None = None
        if upload_digests:
            canonical = json.dumps(
                {"version": 1, "uploads": upload_digests},
                separators=(",", ":"),
                sort_keys=True,
            ).encode("utf-8")
            combined_upload_sha = _sha256_hex(canonical)

        if emit_progress is not None:
            emit_progress(100, "staged", f"Multi-segment set staged ({prediction_status}, {non_empty_count}/{len(staged_segments)} non-empty).")
        if emit_stderr is not None:
            emit_stderr(
                f"[spatial-worker] algorithm.applyMaskSet segments={len(staged_segments)} nonEmpty={non_empty_count} status={prediction_status} overlaps={len(overlap_summary)}"
            )

        return {
            "schemaVersion": SCHEMA_VERSION,
            "predictionStatus": prediction_status,
            "totalMeasuredUploadByteLength": total_upload_bytes,
            "combinedUploadDigestSha256": combined_upload_sha,
            "stagedSegments": staged_segments,
            "deltas": deltas,
            "overlapSummary": overlap_summary,
        }
    except Exception:
        cleanup_staging_temp_files(output_dir)
        raise
