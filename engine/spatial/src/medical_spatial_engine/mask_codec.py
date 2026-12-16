"""Production D05 binary mask checkpoint codec.

Implements Medical Spatial Decision D05 (docs/adr/0005-volume-and-mask-storage.md,
docs/plan.md §7.1–7.2):
- Independent per-segment binary masks ({0, 1}) sharing a RegularGrid.
- Empty objects store metadata only (bboxXYZ: null, chunks: [], payloadByteLength: 0)
  with canonical empty D05 logicalMaskSha256.
- Non-empty objects crop to tight half-open global bboxXYZ = [x0, x1, y0, y1, z0, z1],
  pack each row along X in LSB-first bit order (np.packbits(..., bitorder='little'))
  with zero-padded trailing bits in the final byte of each row, and split local Z into
  independent compressed chunks (default: 8 slices, Zstd level 1; tail chunk preserves
  exact remaining depth).
- Chunk index records exact byte offsets, lengths, and SHA-256 digests for both
  compressed and uncompressed chunk bytes; reads verify integrity on every decode.
- Canonical logicalMaskSha256 matches dicom_decode.compute_canonical_logical_mask_sha256
  and is strictly invariant across bbox crop, chunk depth, and compression codec.
"""

from __future__ import annotations

import hashlib
import json
import math
import pathlib
import zlib
from typing import Any

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    _atomic_write_bytes,
    _atomic_write_json,
    compute_canonical_logical_mask_sha256,
    sanitize_public_text,
)
from .geometry import (
    SCHEMA_VERSION,
    GeometryValidationError,
    check_schema_version,
    validate_regular_grid,
)

MASK_CHECKPOINT_SCHEMA_VERSION = SCHEMA_VERSION
MASK_CHECKPOINT_ENCODING_VERSION = 1
DEFAULT_MASK_CODEC = "zstd"
DEFAULT_MASK_COMPRESSION_LEVEL = 1
DEFAULT_MASK_CHUNK_DEPTH_Z = 8
SUPPORTED_MASK_CODECS = ("zstd", "zlib")


class MaskCodecError(Exception):
    """Structured D05 mask checkpoint error with path-redacted public messages."""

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
            f"Mask checkpoint operation failed with {code}.",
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


def _sha256_hex(data: bytes | memoryview) -> str:
    return hashlib.sha256(data).hexdigest()


def compute_empty_logical_mask_sha256(nx: int, ny: int, nz: int) -> str:
    """Compute canonical D05 logicalMaskSha256 for an all-zero mask without full allocation."""
    if not (_is_strict_int(nx) and _is_strict_int(ny) and _is_strict_int(nz)):
        raise MaskCodecError("INVALID_ARGUMENT", "Grid dimensions must be positive integers.")
    if nx < 1 or ny < 1 or nz < 1:
        raise MaskCodecError("INVALID_ARGUMENT", "Grid dimensions must be positive integers.")
    empty_token = hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()
    canonical_doc = json.dumps(
        {
            "version": 1,
            "dimensionsXYZ": [int(nx), int(ny), int(nz)],
            "sliceDigests": [empty_token] * int(nz),
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(canonical_doc).hexdigest()


def _validate_grid_for_codec(reference_grid: Any) -> tuple[int, int, int]:
    try:
        validated = validate_regular_grid(reference_grid)
    except GeometryValidationError as exc:
        raise MaskCodecError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc
    nx, ny, nz = validated["dimensionsXYZ"]
    return int(nx), int(ny), int(nz)


def _validate_codec_and_level(codec: Any, compression_level: Any) -> tuple[str, int]:
    if not isinstance(codec, str) or codec not in SUPPORTED_MASK_CODECS:
        raise MaskCodecError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported mask checkpoint codec '{codec}'.",
            details={
                "reason": "UNSUPPORTED_CODEC",
                "codec": codec if isinstance(codec, str) else None,
                "supportedCodecs": list(SUPPORTED_MASK_CODECS),
            },
            suggestions=["Use codec 'zstd' (default) or 'zlib'."],
        )
    if not _is_strict_int(compression_level):
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "compressionLevel must be an integer.",
            details={"field": "compressionLevel"},
        )
    max_level = 22 if codec == "zstd" else 9
    if compression_level < 1 or compression_level > max_level:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            f"compressionLevel for codec '{codec}' must be between 1 and {max_level}.",
            details={"codec": codec, "compressionLevel": compression_level, "maxLevel": max_level},
        )
    return codec, int(compression_level)


def encode_mask_checkpoint(
    mask_zyx: np.ndarray,
    *,
    reference_grid: dict[str, Any],
    segment_number: int = 1,
    segment_label: str = "Segment_1",
    codec: str = DEFAULT_MASK_CODEC,
    compression_level: int = DEFAULT_MASK_COMPRESSION_LEVEL,
    chunk_depth_z: int = DEFAULT_MASK_CHUNK_DEPTH_Z,
    precomputed_logical_mask_sha256: str | None = None,
) -> tuple[dict[str, Any], bytes]:
    """Encode a 3D [z, y, x] binary ({0, 1}) mask into a D05 checkpoint manifest + payload."""
    nx, ny, nz = _validate_grid_for_codec(reference_grid)
    codec_name, level = _validate_codec_and_level(codec, compression_level)

    if not _is_strict_int(segment_number) or segment_number < 1:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "segmentNumber must be a positive integer.",
            details={"field": "segmentNumber"},
        )
    if not isinstance(segment_label, str) or not segment_label.strip():
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "segmentLabel must be a non-empty string.",
            details={"field": "segmentLabel"},
        )
    safe_label = sanitize_public_text(segment_label, f"Segment_{segment_number}")

    if not _is_strict_int(chunk_depth_z) or chunk_depth_z < 0:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "chunkDepthZ must be a non-negative integer (0 for full-object single chunk, default 8).",
            details={"field": "chunkDepthZ"},
        )

    if not isinstance(mask_zyx, np.ndarray) or mask_zyx.ndim != 3:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "mask_zyx must be a 3D NumPy array in [z, y, x] order.",
        )

    expected_shape = (nz, ny, nx)
    if tuple(mask_zyx.shape) != expected_shape:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            f"Mask shape {list(mask_zyx.shape)} does not match referenceGrid shapeZYX {list(expected_shape)}.",
            details={"actualShapeZYX": list(mask_zyx.shape), "expectedShapeZYX": list(expected_shape)},
        )

    if mask_zyx.dtype == np.bool_:
        mask_u8 = mask_zyx.astype(np.uint8, copy=False)
    elif np.issubdtype(mask_zyx.dtype, np.integer):
        min_val = int(mask_zyx.min())
        max_val = int(mask_zyx.max())
        if min_val < 0 or max_val > 1:
            raise MaskCodecError(
                "INVALID_ARGUMENT",
                f"Binary mask must contain only {{0, 1}} values (found range [{min_val}, {max_val}]).",
                details={"minValue": min_val, "maxValue": max_val},
            )
        mask_u8 = mask_zyx.astype(np.uint8, copy=False)
    else:
        raise MaskCodecError(
            "UNSUPPORTED_FORMAT",
            f"Binary mask dtype '{mask_zyx.dtype}' is not supported; expected bool or integer {{0, 1}}.",
            details={"reason": "UNSUPPORTED_MASK_DTYPE", "dtype": str(mask_zyx.dtype)},
        )

    mask_bool = mask_u8 != 0
    z_occupied = np.flatnonzero(mask_bool.any(axis=(1, 2)))
    if z_occupied.size == 0:
        logical_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        manifest: dict[str, Any] = {
            "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
            "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
            "codec": codec_name,
            "compressionLevel": level,
            "chunkDepthZ": int(chunk_depth_z),
            "segmentNumber": int(segment_number),
            "segmentLabel": safe_label,
            "referenceGrid": reference_grid,
            "empty": True,
            "bboxXYZ": None,
            "localDimsXYZ": [0, 0, 0],
            "rowStrideBytes": 0,
            "voxelCount": 0,
            "logicalMaskSha256": logical_sha,
            "payloadByteLength": 0,
            "indexByteLength": 0,
            "chunks": [],
        }
        return manifest, b""

    z0 = int(z_occupied[0])
    z1 = int(z_occupied[-1]) + 1
    z_slab = mask_bool[z0:z1]
    y_occupied = np.flatnonzero(z_slab.any(axis=(0, 2)))
    y0 = int(y_occupied[0])
    y1 = int(y_occupied[-1]) + 1
    zy_slab = z_slab[:, y0:y1, :]
    x_occupied = np.flatnonzero(zy_slab.any(axis=(0, 1)))
    x0 = int(x_occupied[0])
    x1 = int(x_occupied[-1]) + 1

    lx = x1 - x0
    ly = y1 - y0
    lz = z1 - z0
    crop = np.ascontiguousarray(mask_u8[z0:z1, y0:y1, x0:x1])
    voxel_count = int(np.count_nonzero(crop))

    # Row-wise LSB-first bit-packing along X with trailing partial-byte bits zero-padded
    packed = np.ascontiguousarray(np.packbits(crop, axis=2, bitorder="little"))
    row_stride_bytes = int(packed.shape[2])
    assert row_stride_bytes == math.ceil(lx / 8)

    step = lz if chunk_depth_z == 0 else min(int(chunk_depth_z), lz)
    compressor = zstd.ZstdCompressor(level=level) if codec_name == "zstd" else None

    chunks: list[dict[str, Any]] = []
    payload_parts: list[bytes] = []
    byte_offset = 0

    for chunk_index, local_z_start in enumerate(range(0, lz, step)):
        local_z_end = min(local_z_start + step, lz)
        raw_chunk = packed[local_z_start:local_z_end].tobytes(order="C")
        if compressor is not None:
            comp_chunk = compressor.compress(raw_chunk)
        else:
            comp_chunk = zlib.compress(raw_chunk, level)

        comp_len = len(comp_chunk)
        chunks.append(
            {
                "chunkIndex": chunk_index,
                "localZStart": local_z_start,
                "localZEnd": local_z_end,
                "globalZStart": z0 + local_z_start,
                "globalZEnd": z0 + local_z_end,
                "byteOffset": byte_offset,
                "compressedByteLength": comp_len,
                "uncompressedByteLength": len(raw_chunk),
                "compressedSha256": _sha256_hex(comp_chunk),
                "uncompressedSha256": _sha256_hex(raw_chunk),
            }
        )
        payload_parts.append(comp_chunk)
        byte_offset += comp_len

    payload_bytes = b"".join(payload_parts)
    index_bytes = json.dumps(chunks, separators=(",", ":"), sort_keys=True).encode("utf-8")
    logical_sha = (
        precomputed_logical_mask_sha256
        if precomputed_logical_mask_sha256 is not None
        else compute_canonical_logical_mask_sha256(mask_u8)
    )

    manifest = {
        "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
        "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
        "codec": codec_name,
        "compressionLevel": level,
        "chunkDepthZ": int(chunk_depth_z),
        "segmentNumber": int(segment_number),
        "segmentLabel": safe_label,
        "referenceGrid": reference_grid,
        "empty": False,
        "bboxXYZ": [x0, x1, y0, y1, z0, z1],
        "localDimsXYZ": [lx, ly, lz],
        "rowStrideBytes": row_stride_bytes,
        "voxelCount": voxel_count,
        "logicalMaskSha256": logical_sha,
        "payloadByteLength": len(payload_bytes),
        "indexByteLength": len(index_bytes),
        "chunks": chunks,
    }
    return manifest, payload_bytes


def compute_canonical_logical_mask_sha256_from_crop(
    crop_u8: np.ndarray,
    bbox_xyz: tuple[int, int, int, int, int, int] | list[int],
    dimensions_xyz: tuple[int, int, int],
) -> str:
    """Compute canonical D05 logicalMaskSha256 from a tight [lz, ly, lx] binary crop."""
    nx, ny, nz = int(dimensions_xyz[0]), int(dimensions_xyz[1]), int(dimensions_xyz[2])
    x0, x1, y0, y1, z0, z1 = (
        int(bbox_xyz[0]),
        int(bbox_xyz[1]),
        int(bbox_xyz[2]),
        int(bbox_xyz[3]),
        int(bbox_xyz[4]),
        int(bbox_xyz[5]),
    )
    empty_token = hashlib.sha256(f"empty-slice\0{ny}x{nx}".encode("ascii")).hexdigest()
    prefix = f"bit-slice-v1\0{ny}x{nx}\0".encode("ascii")

    slice_digests = [empty_token] * nz
    scratch_plane = np.zeros((ny, nx), dtype=np.uint8)
    for local_z in range(z1 - z0):
        sub = crop_u8[local_z]
        if not np.any(sub):
            continue
        scratch_plane[y0:y1, x0:x1] = (sub > 0).astype(np.uint8, copy=False)
        packed = np.packbits(scratch_plane, axis=1, bitorder="little")
        h = hashlib.sha256(prefix)
        h.update(packed.tobytes(order="C"))
        slice_digests[z0 + local_z] = h.hexdigest()
        scratch_plane[y0:y1, x0:x1] = 0

    canonical_doc = json.dumps(
        {
            "version": 1,
            "dimensionsXYZ": [nx, ny, nz],
            "sliceDigests": slice_digests,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(canonical_doc).hexdigest()


def encode_mask_checkpoint_from_crop(
    crop_zyx: np.ndarray | None,
    bbox_xyz: tuple[int, int, int, int, int, int] | list[int] | None,
    *,
    reference_grid: dict[str, Any],
    segment_number: int = 1,
    segment_label: str = "Segment_1",
    codec: str = DEFAULT_MASK_CODEC,
    compression_level: int = DEFAULT_MASK_COMPRESSION_LEVEL,
    chunk_depth_z: int = DEFAULT_MASK_CHUNK_DEPTH_Z,
    precomputed_logical_mask_sha256: str | None = None,
) -> tuple[dict[str, Any], bytes]:
    """Encode a tight [lz, ly, lx] binary crop directly into a D05 checkpoint without allocating full-volume mask."""
    nx, ny, nz = _validate_grid_for_codec(reference_grid)
    codec_name, level = _validate_codec_and_level(codec, compression_level)

    if not _is_strict_int(segment_number) or segment_number < 1:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "segmentNumber must be a positive integer.",
            details={"field": "segmentNumber"},
        )
    if not isinstance(segment_label, str) or not segment_label.strip():
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "segmentLabel must be a non-empty string.",
            details={"field": "segmentLabel"},
        )
    safe_label = sanitize_public_text(segment_label, f"Segment_{segment_number}")

    if not _is_strict_int(chunk_depth_z) or chunk_depth_z < 0:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "chunkDepthZ must be a non-negative integer (0 for full-object single chunk, default 8).",
            details={"field": "chunkDepthZ"},
        )

    if crop_zyx is None or bbox_xyz is None or crop_zyx.size == 0 or not np.any(crop_zyx):
        logical_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        manifest: dict[str, Any] = {
            "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
            "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
            "codec": codec_name,
            "compressionLevel": level,
            "chunkDepthZ": int(chunk_depth_z),
            "segmentNumber": int(segment_number),
            "segmentLabel": safe_label,
            "referenceGrid": reference_grid,
            "empty": True,
            "bboxXYZ": None,
            "localDimsXYZ": [0, 0, 0],
            "rowStrideBytes": 0,
            "voxelCount": 0,
            "logicalMaskSha256": logical_sha,
            "payloadByteLength": 0,
            "indexByteLength": 0,
            "chunks": [],
        }
        return manifest, b""

    bx0, bx1, by0, by1, bz0, bz1 = (
        int(bbox_xyz[0]),
        int(bbox_xyz[1]),
        int(bbox_xyz[2]),
        int(bbox_xyz[3]),
        int(bbox_xyz[4]),
        int(bbox_xyz[5]),
    )
    crop_bool = crop_zyx != 0
    z_occ = np.flatnonzero(crop_bool.any(axis=(1, 2)))
    if z_occ.size == 0:
        return encode_mask_checkpoint_from_crop(
            None,
            None,
            reference_grid=reference_grid,
            segment_number=segment_number,
            segment_label=segment_label,
            codec=codec,
            compression_level=compression_level,
            chunk_depth_z=chunk_depth_z,
        )
    lz0, lz1 = int(z_occ[0]), int(z_occ[-1]) + 1
    z_slab = crop_bool[lz0:lz1]
    y_occ = np.flatnonzero(z_slab.any(axis=(0, 2)))
    ly0, ly1 = int(y_occ[0]), int(y_occ[-1]) + 1
    zy_slab = z_slab[:, ly0:ly1, :]
    x_occ = np.flatnonzero(zy_slab.any(axis=(0, 1)))
    lx0, lx1 = int(x_occ[0]), int(x_occ[-1]) + 1

    x0, x1 = bx0 + lx0, bx0 + lx1
    y0, y1 = by0 + ly0, by0 + ly1
    z0, z1 = bz0 + lz0, bz0 + lz1
    lx, ly, lz = x1 - x0, y1 - y0, z1 - z0
    crop = np.ascontiguousarray((crop_zyx[lz0:lz1, ly0:ly1, lx0:lx1] != 0).astype(np.uint8, copy=False))
    voxel_count = int(np.count_nonzero(crop))

    packed = np.ascontiguousarray(np.packbits(crop, axis=2, bitorder="little"))
    row_stride_bytes = int(packed.shape[2])
    assert row_stride_bytes == math.ceil(lx / 8)

    step = lz if chunk_depth_z == 0 else min(int(chunk_depth_z), lz)
    compressor = zstd.ZstdCompressor(level=level) if codec_name == "zstd" else None

    chunks: list[dict[str, Any]] = []
    payload_parts: list[bytes] = []
    byte_offset = 0

    for chunk_index, local_z_start in enumerate(range(0, lz, step)):
        local_z_end = min(local_z_start + step, lz)
        raw_chunk = packed[local_z_start:local_z_end].tobytes(order="C")
        if compressor is not None:
            comp_chunk = compressor.compress(raw_chunk)
        else:
            comp_chunk = zlib.compress(raw_chunk, level)

        comp_len = len(comp_chunk)
        chunks.append(
            {
                "chunkIndex": chunk_index,
                "localZStart": local_z_start,
                "localZEnd": local_z_end,
                "globalZStart": z0 + local_z_start,
                "globalZEnd": z0 + local_z_end,
                "byteOffset": byte_offset,
                "compressedByteLength": comp_len,
                "uncompressedByteLength": len(raw_chunk),
                "compressedSha256": _sha256_hex(comp_chunk),
                "uncompressedSha256": _sha256_hex(raw_chunk),
            }
        )
        payload_parts.append(comp_chunk)
        byte_offset += comp_len

    payload_bytes = b"".join(payload_parts)
    index_bytes = json.dumps(chunks, separators=(",", ":"), sort_keys=True).encode("utf-8")
    logical_sha = (
        precomputed_logical_mask_sha256
        if precomputed_logical_mask_sha256 is not None
        else compute_canonical_logical_mask_sha256_from_crop(crop, (x0, x1, y0, y1, z0, z1), (nx, ny, nz))
    )

    manifest = {
        "schemaVersion": MASK_CHECKPOINT_SCHEMA_VERSION,
        "encodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
        "codec": codec_name,
        "compressionLevel": level,
        "chunkDepthZ": int(chunk_depth_z),
        "segmentNumber": int(segment_number),
        "segmentLabel": safe_label,
        "referenceGrid": reference_grid,
        "empty": False,
        "bboxXYZ": [x0, x1, y0, y1, z0, z1],
        "localDimsXYZ": [lx, ly, lz],
        "rowStrideBytes": row_stride_bytes,
        "voxelCount": voxel_count,
        "logicalMaskSha256": logical_sha,
        "payloadByteLength": len(payload_bytes),
        "indexByteLength": len(index_bytes),
        "chunks": chunks,
    }
    return manifest, payload_bytes


def validate_mask_checkpoint_manifest(
    manifest: Any,
    payload_byte_length: int | None = None,
) -> dict[str, Any]:
    """Validate a D05 mask checkpoint manifest and optional payload byte length."""
    try:
        check_schema_version(manifest)
    except GeometryValidationError as exc:
        raise MaskCodecError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    enc_ver = manifest.get("encodingVersion")
    if not _is_strict_int(enc_ver):
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "Mask checkpoint manifest is missing a valid integer encodingVersion.",
            details={"field": "encodingVersion"},
        )
    if enc_ver != MASK_CHECKPOINT_ENCODING_VERSION:
        raise MaskCodecError(
            "UNSUPPORTED_FORMAT",
            f"Unsupported mask checkpoint encodingVersion {enc_ver}; supported encodingVersion is {MASK_CHECKPOINT_ENCODING_VERSION}.",
            details={
                "reason": "UNSUPPORTED_ENCODING_VERSION",
                "receivedEncodingVersion": enc_ver,
                "supportedEncodingVersion": MASK_CHECKPOINT_ENCODING_VERSION,
            },
            suggestions=[
                f"Re-encode or migrate the mask checkpoint to encodingVersion {MASK_CHECKPOINT_ENCODING_VERSION}."
            ],
        )

    _validate_codec_and_level(manifest.get("codec"), manifest.get("compressionLevel"))
    nx, ny, nz = _validate_grid_for_codec(manifest.get("referenceGrid"))

    chunk_depth_z = manifest.get("chunkDepthZ")
    if not _is_strict_int(chunk_depth_z) or chunk_depth_z < 0:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "Manifest chunkDepthZ must be a non-negative integer.",
            details={"field": "chunkDepthZ"},
        )

    empty = manifest.get("empty")
    if not isinstance(empty, bool):
        raise MaskCodecError("INVALID_ARGUMENT", "Manifest empty flag must be a boolean.")

    declared_payload_len = manifest.get("payloadByteLength")
    if not _is_strict_int(declared_payload_len) or declared_payload_len < 0:
        raise MaskCodecError(
            "INVALID_ARGUMENT",
            "Manifest payloadByteLength must be a non-negative integer.",
        )

    if payload_byte_length is not None and payload_byte_length < declared_payload_len:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Mask checkpoint payload is truncated: expected at least {declared_payload_len} bytes, got {payload_byte_length}.",
            details={
                "reason": "TRUNCATED_PAYLOAD",
                "expectedByteLength": declared_payload_len,
                "actualByteLength": payload_byte_length,
            },
        )

    chunks = manifest.get("chunks")
    if not isinstance(chunks, list):
        raise MaskCodecError("CORRUPT_ASSET", "Manifest chunks field must be a list.")

    logical_sha = manifest.get("logicalMaskSha256")
    if not isinstance(logical_sha, str) or len(logical_sha) != 64:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            "Manifest logicalMaskSha256 must be a 64-character SHA-256 hex digest.",
            details={"reason": "INVALID_LOGICAL_DIGEST"},
        )

    if empty:
        empty_local_dims = manifest.get("localDimsXYZ")
        empty_row_stride = manifest.get("rowStrideBytes")
        empty_voxel_count = manifest.get("voxelCount")
        if (
            manifest.get("bboxXYZ") is not None
            or chunks
            or declared_payload_len != 0
            or empty_local_dims != [0, 0, 0]
            or not _is_strict_int(empty_row_stride)
            or empty_row_stride != 0
            or not _is_strict_int(empty_voxel_count)
            or empty_voxel_count != 0
        ):
            raise MaskCodecError(
                "CORRUPT_ASSET",
                "Empty mask checkpoint manifest has inconsistent bbox, dimensions, voxelCount, chunks, or payloadByteLength.",
                details={"reason": "INCONSISTENT_EMPTY_MANIFEST"},
            )
        return {
            "nx": nx,
            "ny": ny,
            "nz": nz,
            "empty": True,
            "bbox": None,
            "lx": 0,
            "ly": 0,
            "lz": 0,
            "row_stride_bytes": 0,
            "chunks": [],
            "codec": manifest["codec"],
            "payload_byte_length": 0,
        }

    bbox = manifest.get("bboxXYZ")
    if not isinstance(bbox, list) or len(bbox) != 6 or not all(_is_strict_int(v) for v in bbox):
        raise MaskCodecError(
            "CORRUPT_ASSET",
            "Non-empty mask checkpoint manifest must specify integer bboxXYZ [x0,x1,y0,y1,z0,z1].",
            details={"reason": "INVALID_BBOX"},
        )
    x0, x1, y0, y1, z0, z1 = bbox
    if not (0 <= x0 < x1 <= nx and 0 <= y0 < y1 <= ny and 0 <= z0 < z1 <= nz):
        raise MaskCodecError(
            "CORRUPT_ASSET",
            "Mask checkpoint bboxXYZ is out of referenceGrid bounds.",
            details={"reason": "BBOX_OUT_OF_BOUNDS", "bboxXYZ": bbox, "dimensionsXYZ": [nx, ny, nz]},
        )

    lx, ly, lz = x1 - x0, y1 - y0, z1 - z0
    local_dims = manifest.get("localDimsXYZ")
    if local_dims != [lx, ly, lz]:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            "Manifest localDimsXYZ does not match bboxXYZ extents.",
            details={"reason": "LOCAL_DIMS_MISMATCH"},
        )

    expected_stride = math.ceil(lx / 8)
    row_stride = manifest.get("rowStrideBytes")
    if not _is_strict_int(row_stride) or row_stride != expected_stride:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Manifest rowStrideBytes {row_stride} does not match ceil({lx} / 8) = {expected_stride}.",
            details={"reason": "ROW_STRIDE_MISMATCH"},
        )

    if not chunks:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            "Non-empty mask checkpoint manifest contains zero chunk entries.",
            details={"reason": "MISSING_CHUNK_ENTRY"},
        )

    expected_local_z = 0
    for idx, entry in enumerate(chunks):
        if not isinstance(entry, dict):
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk entry {idx} is not a JSON object.",
                details={"reason": "MALFORMED_CHUNK_ENTRY", "chunkIndex": idx},
            )
        chunk_index = entry.get("chunkIndex")
        if not _is_strict_int(chunk_index) or chunk_index != idx:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk entry {idx} has missing or non-sequential chunkIndex.",
                details={"reason": "MALFORMED_CHUNK_ENTRY", "chunkIndex": idx},
            )
        lz_s = entry.get("localZStart")
        lz_e = entry.get("localZEnd")
        gz_s = entry.get("globalZStart")
        gz_e = entry.get("globalZEnd")
        offset = entry.get("byteOffset")
        comp_len = entry.get("compressedByteLength")
        uncomp_len = entry.get("uncompressedByteLength")
        comp_sha = entry.get("compressedSha256")
        uncomp_sha = entry.get("uncompressedSha256")

        if not all(
            _is_strict_int(v) for v in (lz_s, lz_e, gz_s, gz_e, offset, comp_len, uncomp_len)
        ):
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk entry {idx} has missing or non-integer range/size fields.",
                details={"reason": "MALFORMED_CHUNK_ENTRY", "chunkIndex": idx},
            )
        if lz_s != expected_local_z or lz_e <= lz_s or lz_e > lz:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk index gap or overlap detected at chunk {idx} (expected localZStart={expected_local_z}, got [{lz_s}, {lz_e})).",
                details={"reason": "MISSING_CHUNK_ENTRY", "chunkIndex": idx},
            )
        if gz_s != z0 + lz_s or gz_e != z0 + lz_e:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {idx} global Z range does not match bbox z0 + local Z range.",
                details={"reason": "CHUNK_GLOBAL_Z_MISMATCH", "chunkIndex": idx},
            )
        expected_uncomp = (lz_e - lz_s) * ly * row_stride
        if uncomp_len != expected_uncomp:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {idx} uncompressedByteLength {uncomp_len} does not match expected {expected_uncomp}.",
                details={"reason": "UNCOMPRESSED_LENGTH_MISMATCH", "chunkIndex": idx},
            )
        if offset < 0 or comp_len <= 0 or offset + comp_len > declared_payload_len:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {idx} byte range [{offset}, {offset + comp_len}) exceeds payloadByteLength {declared_payload_len}.",
                details={"reason": "CHUNK_BYTE_RANGE_OUT_OF_BOUNDS", "chunkIndex": idx},
            )
        if not (isinstance(comp_sha, str) and len(comp_sha) == 64 and isinstance(uncomp_sha, str) and len(uncomp_sha) == 64):
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {idx} is missing valid SHA-256 checksums.",
                details={"reason": "MISSING_CHUNK_CHECKSUM", "chunkIndex": idx},
            )
        expected_local_z = lz_e

    if expected_local_z != lz:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            f"Chunk index ends at local Z {expected_local_z}, missing trailing slices up to {lz}.",
            details={
                "reason": "MISSING_CHUNK_ENTRY",
                "coveredLocalZ": expected_local_z,
                "expectedLocalZ": lz,
            },
        )

    return {
        "nx": nx,
        "ny": ny,
        "nz": nz,
        "empty": False,
        "bbox": (x0, x1, y0, y1, z0, z1),
        "lx": lx,
        "ly": ly,
        "lz": lz,
        "row_stride_bytes": row_stride,
        "chunks": chunks,
        "codec": manifest["codec"],
        "payload_byte_length": declared_payload_len,
    }


class MaskCheckpointReader:
    """Validated reader for random slice access and full decode of a D05 mask checkpoint."""

    def __init__(
        self,
        manifest: dict[str, Any],
        payload_bytes: bytes | bytearray | memoryview,
    ) -> None:
        if not isinstance(payload_bytes, (bytes, bytearray, memoryview)):
            raise MaskCodecError(
                "INVALID_ARGUMENT",
                "payload_bytes must be a bytes-like object.",
            )
        self._payload = memoryview(payload_bytes)
        info = validate_mask_checkpoint_manifest(manifest, len(self._payload))
        self.manifest = manifest
        self.nx: int = info["nx"]
        self.ny: int = info["ny"]
        self.nz: int = info["nz"]
        self.empty: bool = info["empty"]
        self.bbox: tuple[int, int, int, int, int, int] | None = info["bbox"]
        self.lx: int = info["lx"]
        self.ly: int = info["ly"]
        self.lz: int = info["lz"]
        self.row_stride_bytes: int = info["row_stride_bytes"]
        self.chunks: list[dict[str, Any]] = info["chunks"]
        self.codec: str = info["codec"]
        self._plane_packed_bytes = self.ly * self.row_stride_bytes
        self._zstd_decompressor = zstd.ZstdDecompressor() if self.codec == "zstd" else None

        # Precompute O(1) lookup from local_z -> (chunk_entry, offset_in_chunk)
        self._local_z_lookup: list[tuple[dict[str, Any], int]] = []
        for entry in self.chunks:
            lz_s = int(entry["localZStart"])
            lz_e = int(entry["localZEnd"])
            for local_z in range(lz_s, lz_e):
                self._local_z_lookup.append((entry, local_z - lz_s))

    def _decode_chunk_verified(self, entry: dict[str, Any]) -> bytes:
        offset = int(entry["byteOffset"])
        comp_len = int(entry["compressedByteLength"])
        expected_uncomp_len = int(entry["uncompressedByteLength"])
        comp_view = self._payload[offset : offset + comp_len]
        if len(comp_view) != comp_len:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {entry['chunkIndex']} compressed slice is truncated.",
                details={"reason": "TRUNCATED_CHUNK", "chunkIndex": entry["chunkIndex"]},
            )

        actual_comp_sha = _sha256_hex(comp_view)
        if actual_comp_sha != entry["compressedSha256"]:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {entry['chunkIndex']} compressed SHA-256 verification failed.",
                details={
                    "reason": "COMPRESSED_CHECKSUM_MISMATCH",
                    "chunkIndex": entry["chunkIndex"],
                },
            )

        try:
            if self._zstd_decompressor is not None:
                raw_bytes = self._zstd_decompressor.decompress(
                    comp_view,
                    max_output_size=expected_uncomp_len,
                )
            else:
                decomp = zlib.decompressobj()
                raw_bytes = decomp.decompress(comp_view, expected_uncomp_len + 1)
                if decomp.unconsumed_tail or not decomp.eof or len(raw_bytes) > expected_uncomp_len:
                    raise MaskCodecError(
                        "CORRUPT_ASSET",
                        f"Chunk {entry['chunkIndex']} zlib stream exceeded expected uncompressed length {expected_uncomp_len} or was incomplete.",
                        details={
                            "reason": "UNCOMPRESSED_LENGTH_MISMATCH",
                            "chunkIndex": entry["chunkIndex"],
                            "expectedByteLength": expected_uncomp_len,
                        },
                    )
        except MaskCodecError:
            raise
        except Exception as exc:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Failed to decompress chunk {entry['chunkIndex']} with codec '{self.codec}'.",
                details={
                    "reason": "DECOMPRESSION_FAILED",
                    "chunkIndex": entry["chunkIndex"],
                    "codec": self.codec,
                    "errorType": type(exc).__name__,
                },
            ) from exc

        if len(raw_bytes) != expected_uncomp_len:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {entry['chunkIndex']} decompressed length {len(raw_bytes)} does not match expected {expected_uncomp_len}.",
                details={
                    "reason": "UNCOMPRESSED_LENGTH_MISMATCH",
                    "chunkIndex": entry["chunkIndex"],
                    "expectedByteLength": expected_uncomp_len,
                    "actualByteLength": len(raw_bytes),
                },
            )

        actual_uncomp_sha = _sha256_hex(raw_bytes)
        if actual_uncomp_sha != entry["uncompressedSha256"]:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                f"Chunk {entry['chunkIndex']} uncompressed SHA-256 verification failed.",
                details={
                    "reason": "UNCOMPRESSED_CHECKSUM_MISMATCH",
                    "chunkIndex": entry["chunkIndex"],
                },
            )

        return raw_bytes

    def read_local_crop_slice(self, local_z: int) -> np.ndarray:
        """Read and verify a single local Z slice within the non-empty bbox as [ly, lx] uint8."""
        if self.empty:
            raise MaskCodecError(
                "INVALID_ARGUMENT",
                "Cannot read local bbox slice from an empty mask checkpoint.",
            )
        if not _is_strict_int(local_z) or local_z < 0 or local_z >= self.lz:
            raise MaskCodecError(
                "INVALID_ARGUMENT",
                f"local_z {local_z} is out of range [0, {self.lz}).",
                details={"localZ": local_z, "localDepthZ": self.lz},
            )
        entry, offset_in_chunk = self._local_z_lookup[local_z]
        raw_bytes = self._decode_chunk_verified(entry)
        plane_packed = np.frombuffer(
            raw_bytes,
            dtype=np.uint8,
            count=self._plane_packed_bytes,
            offset=offset_in_chunk * self._plane_packed_bytes,
        ).reshape((self.ly, self.row_stride_bytes))
        return np.unpackbits(plane_packed, axis=1, count=self.lx, bitorder="little")

    def read_global_slice(self, global_z: int) -> np.ndarray:
        """Read and verify a single global Z slice as [ny, nx] uint8 {0, 1}."""
        if not _is_strict_int(global_z) or global_z < 0 or global_z >= self.nz:
            raise MaskCodecError(
                "INVALID_ARGUMENT",
                f"global_z {global_z} is out of range [0, {self.nz}).",
                details={"globalZ": global_z, "dimensionsZ": self.nz},
            )
        plane = np.zeros((self.ny, self.nx), dtype=np.uint8)
        if self.empty or self.bbox is None:
            return plane
        x0, x1, y0, y1, z0, z1 = self.bbox
        if global_z < z0 or global_z >= z1:
            return plane
        crop_slice = self.read_local_crop_slice(global_z - z0)
        plane[y0:y1, x0:x1] = crop_slice
        return plane

    def decode_full_mask(self) -> np.ndarray:
        """Decode all chunks into a full [nz, ny, nx] uint8 {0, 1} mask and verify D05 digest."""
        full = np.zeros((self.nz, self.ny, self.nx), dtype=np.uint8)
        if not self.empty and self.bbox is not None:
            x0, x1, y0, y1, z0, _z1 = self.bbox
            for entry in self.chunks:
                raw_bytes = self._decode_chunk_verified(entry)
                lz_s = int(entry["localZStart"])
                lz_e = int(entry["localZEnd"])
                chunk_depth = lz_e - lz_s
                packed_chunk = np.frombuffer(raw_bytes, dtype=np.uint8).reshape(
                    (chunk_depth, self.ly, self.row_stride_bytes)
                )
                unpacked_chunk = np.unpackbits(
                    packed_chunk,
                    axis=2,
                    count=self.lx,
                    bitorder="little",
                )
                full[z0 + lz_s : z0 + lz_e, y0:y1, x0:x1] = unpacked_chunk

        actual_logical_sha = compute_canonical_logical_mask_sha256(full)
        if actual_logical_sha != self.manifest["logicalMaskSha256"]:
            raise MaskCodecError(
                "CORRUPT_ASSET",
                "Decoded mask canonical logicalMaskSha256 does not match manifest digest.",
                details={
                    "reason": "LOGICAL_DIGEST_MISMATCH",
                    "expectedLogicalMaskSha256": self.manifest["logicalMaskSha256"],
                    "actualLogicalMaskSha256": actual_logical_sha,
                },
            )
        return full


def read_global_slice(
    manifest: dict[str, Any],
    payload_bytes: bytes | bytearray | memoryview,
    global_z: int,
) -> np.ndarray:
    """Validate and decode a single global Z slice [ny, nx] uint8 {0, 1} from a D05 checkpoint."""
    return MaskCheckpointReader(manifest, payload_bytes).read_global_slice(global_z)


def decode_full_mask(
    manifest: dict[str, Any],
    payload_bytes: bytes | bytearray | memoryview,
) -> np.ndarray:
    """Validate and decode an entire [nz, ny, nx] uint8 {0, 1} mask from a D05 checkpoint."""
    return MaskCheckpointReader(manifest, payload_bytes).decode_full_mask()


def write_mask_checkpoint_files(
    out_dir: pathlib.Path,
    manifest: dict[str, Any],
    payload_bytes: bytes,
    *,
    prefix: str = "mask_checkpoint",
) -> tuple[pathlib.Path, pathlib.Path]:
    """Atomically write checkpoint manifest JSON and binary payload to out_dir."""
    manifest_path = out_dir / f"{prefix}.manifest.json"
    payload_path = out_dir / f"{prefix}.payload.bin"
    _atomic_write_bytes(payload_path, payload_bytes)
    _atomic_write_json(manifest_path, manifest)
    return manifest_path, payload_path


def load_mask_checkpoint_files(
    manifest_path: pathlib.Path,
    payload_path: pathlib.Path,
) -> tuple[dict[str, Any], bytes]:
    """Load checkpoint manifest JSON and binary payload from disk."""
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        payload = payload_path.read_bytes()
    except Exception as exc:
        raise MaskCodecError(
            "CORRUPT_ASSET",
            "Failed to read mask checkpoint manifest or payload file.",
            details={"reason": "CHECKPOINT_IO_FAILED", "errorType": type(exc).__name__},
        ) from exc
    return manifest, payload
