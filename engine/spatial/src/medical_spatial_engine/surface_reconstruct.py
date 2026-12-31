"""Production VTK Flying Edges 3D surface reconstruction engine (MS-28 / SP-01.b).

Implements Medical Spatial plan §6.1 & §8.1–8.3 and Decisions D04, D05, D07, T2:
- Reads a single pinned segment's immutable D05 8-slice Zstd binary mask checkpoint via
  read-only mmap (`mmap.ACCESS_READ`), verifying every chunk's compressed & uncompressed
  SHA-256 and trailing row padding bits without expanding full-volume uint8 arrays.
- Tightly crops to active mask voxels, pads 1 voxel of background (`0`) on all 6 faces,
  and shifts the cropped origin by `-1` voxel along all 3 axes in patient LPS mm space:
      padded_origin_lps = origin_lps + A_3x3 @ [x0 - 1, y0 - 1, z0 - 1]
- Extracts the 0.5 binary isosurface with VTK `vtkFlyingEdges3D`, transforms into patient
  LPS mm via exact 4x4 padded `voxelToWorld`, reverses triangle winding via
  `vtkReverseSense` when `det(A_3x3) < 0` so outward normals stay consistent, applies
  optional `vtkWindowedSincPolyDataFilter` smoothing and `vtkQuadricDecimation`
  simplification (NEVER altering the unsmoothed authoritative source mask volume!),
  counts and removes degenerate triangles, and validates finite geometry & indices
  before staging any file.
- Stages `.vtp` (XML PolyData), `.msbg` (packed WebGL2 binary Float32 vertices/normals +
  Uint32 triangle indices in LPS mm), and `surface-manifest.json` atomically into
  `outputDir` with SHA-256 & byteLength verification and zero host path leaks.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import math
import mmap
import os
import pathlib
import struct
import time
from collections.abc import Callable
from typing import Any

import numpy as np
import zstandard as zstd

from .dicom_decode import (
    DicomDecodeError,
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
    _round_list,
    sanitize_public_text,
)
from .geometry import (
    SCHEMA_VERSION,
    GeometryValidationError,
    check_schema_version,
)
from .mask_codec import (
    MaskCodecError,
    compute_empty_logical_mask_sha256,
    validate_mask_checkpoint_manifest,
)
from .spatial_compute import (
    SpatialComputeError,
    _assert_segment_grid_matches,
    _decompress_and_verify_chunk,
    _validate_binary_mask_representation,
    _validate_standardized_regular_grid,
    cleanup_staging_temp_files,
    resolve_worker_memory_budget,
)
from .surface import (
    VOLUME_MEASUREMENT_NOTE,
    SurfaceReconstructionError,
    _compute_surface_sha256,
    _count_degenerate_triangles,
    _extract_triangles_from_polydata,
    _filter_non_degenerate_polydata,
    _write_vtp_atomic,
)

SPATIAL_RECONSTRUCT_ALGORITHM_ID = "vtk.flying-edges-3d"
SPATIAL_RECONSTRUCT_ALGORITHM_VERSION = "1.0.0"
SPATIAL_RECONSTRUCT_ISOVALUE = 0.5
SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS = 1
SURFACE_BINARY_MAGIC = b"MSBG"
SURFACE_BINARY_FORMAT_VERSION = 1
SURFACE_BINARY_FLAGS = 0x3  # bit 0: normals present, bit 1: patient LPS mm coordinates

STAGED_VTP_FILENAME = "surface.vtp"
STAGED_BINARY_FILENAME = "surface.msbg"
STAGED_MANIFEST_FILENAME = "surface-manifest.json"
MAX_TEST_STEP_DELAY_MS = 2000


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(float(value))
    )


def _resolve_test_step_delay_ms() -> int:
    raw = os.environ.get("MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS")
    if raw is None or not raw.strip():
        return 0
    try:
        parsed = int(raw.strip())
    except ValueError:
        return 0
    return max(0, min(parsed, MAX_TEST_STEP_DELAY_MS))


def _should_inject_invalid_output() -> bool:
    raw = os.environ.get("MS_SPATIAL_RECONSTRUCT_INJECT_INVALID_OUTPUT", "")
    return raw.strip().lower() in ("1", "true", "yes")


def pack_surface_binary_geometry(
    vertices_f32: np.ndarray,
    normals_f32: np.ndarray,
    indices_u32: np.ndarray,
) -> bytes:
    """Pack patient-LPS Float32 vertices/normals and Uint32 triangle indices into MSBG v1."""
    verts = np.ascontiguousarray(vertices_f32, dtype="<f4").reshape((-1, 3))
    norms = np.ascontiguousarray(normals_f32, dtype="<f4").reshape((-1, 3))
    tris = np.ascontiguousarray(indices_u32, dtype="<u4").reshape((-1, 3))
    if verts.shape != norms.shape:
        raise SurfaceReconstructionError(
            "WORKER_FAILED",
            "Output mesh vertex and normal buffer shapes do not match.",
            details={"reason": "INVALID_OUTPUT_MESH"},
        )
    vertex_count = int(verts.shape[0])
    triangle_count = int(tris.shape[0])
    header = SURFACE_BINARY_MAGIC + struct.pack(
        "<5I",
        SURFACE_BINARY_FORMAT_VERSION,
        vertex_count,
        triangle_count,
        SURFACE_BINARY_FLAGS,
        0,
    )
    return header + verts.tobytes() + norms.tobytes() + tris.tobytes()


def estimate_reconstruct_memory_bytes(
    manifest: dict[str, Any],
    *,
    mesh_role: str = "formal",
    decimation_target_reduction: float = 0.0,
) -> tuple[int, list[int]]:
    """Estimate peak working-set bytes required for cropped mask + padded volume + VTK mesh BEFORE allocation."""
    if manifest.get("empty") is True:
        return 65536, [0, 0, 0]
    bbox = manifest.get("bboxXYZ") or manifest.get("bboxIjk")
    if isinstance(bbox, (list, tuple)) and len(bbox) == 6:
        try:
            lx = max(0, int(bbox[1]) - int(bbox[0]))
            ly = max(0, int(bbox[3]) - int(bbox[2]))
            lz = max(0, int(bbox[5]) - int(bbox[4]))
        except (TypeError, ValueError):
            lx = ly = lz = 0
    else:
        local_dims = manifest.get("localDimsXYZ")
        if isinstance(local_dims, (list, tuple)) and len(local_dims) == 3:
            try:
                lx, ly, lz = int(local_dims[0]), int(local_dims[1]), int(local_dims[2])
            except (TypeError, ValueError):
                lx = ly = lz = 0
        else:
            lx = ly = lz = 0
    if lx <= 0 or ly <= 0 or lz <= 0:
        return 65536, [0, 0, 0]
    padded_voxels = (lx + 2) * (ly + 2) * (lz + 2)
    # Working buffers: cropped uint8 (1B) + padded uint8 (1B) + VTK image scalars (1B)
    # + FlyingEdges/triangle/normal buffers (~5B for formal, ~3B for preview/decimated).
    multiplier = 6 if mesh_role == "preview" or decimation_target_reduction >= 0.3 else 8
    chunks = manifest.get("chunks")
    max_chunk_bytes = 0
    if isinstance(chunks, list) and chunks:
        for ch in chunks:
            if isinstance(ch, dict):
                u = ch.get("uncompressedByteLength")
                if isinstance(u, int) and u > max_chunk_bytes:
                    max_chunk_bytes = u
    estimated = padded_voxels * multiplier + max_chunk_bytes * 2
    return max(65536, int(estimated)), [lx, ly, lz]


def _apply_vtk_thread_limit(vtk_mod: Any) -> int | None:
    """Apply VTK_SMP_MAX_THREADS to vtkSMPTools when configured."""
    raw = os.environ.get("VTK_SMP_MAX_THREADS") or os.environ.get("OMP_NUM_THREADS")
    if not raw or not raw.strip():
        return None
    try:
        limit = int(raw.strip())
    except ValueError:
        return None
    if limit < 1:
        return None
    smp = getattr(vtk_mod, "vtkSMPTools", None)
    if smp is not None and hasattr(smp, "SetMaxNumberOfThreads"):
        try:
            smp.SetMaxNumberOfThreads(limit)
        except Exception:
            pass
    return limit


def _decode_cropped_mask_readonly_mmap(
    *,
    manifest: dict[str, Any],
    checkpoint_path: pathlib.Path | None,
    segment_id: str,
    nx: int,
    ny: int,
    nz: int,
    is_cancelled: Callable[[], bool] | None = None,
) -> tuple[np.ndarray | None, tuple[int, int, int, int, int, int] | None, int]:
    """Decode tight cropped uint8 binary mask from a verified D05 checkpoint via read-only mmap."""
    if is_cancelled is not None and is_cancelled():
        raise SurfaceReconstructionError(
            "CANCELLED",
            f"spatial.reconstruct was cancelled before decoding segment '{segment_id}'.",
            details={"reason": "CANCELLED_BEFORE_DECODE", "segmentId": segment_id},
            retryable=False,
        )
    if manifest.get("empty") is True:
        try:
            validate_mask_checkpoint_manifest(manifest, 0)
        except MaskCodecError as exc:
            raise SurfaceReconstructionError(
                exc.code,
                exc.message,
                details={**(exc.details or {}), "segmentId": segment_id},
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

        expected_empty_sha = compute_empty_logical_mask_sha256(nx, ny, nz)
        if manifest.get("logicalMaskSha256") != expected_empty_sha:
            raise SurfaceReconstructionError(
                "CORRUPT_ASSET",
                f"Empty segment '{segment_id}' logicalMaskSha256 does not match canonical empty mask digest.",
                details={"reason": "LOGICAL_DIGEST_MISMATCH", "segmentId": segment_id},
            )
        if checkpoint_path is not None and checkpoint_path.exists():
            if checkpoint_path.stat().st_size != 0:
                raise SurfaceReconstructionError(
                    "CORRUPT_ASSET",
                    f"Empty segment '{segment_id}' references a non-empty checkpoint payload.",
                    details={"reason": "INCONSISTENT_EMPTY_MANIFEST", "segmentId": segment_id},
                )
        return None, None, 0

    if checkpoint_path is None or not checkpoint_path.is_file():
        raise SurfaceReconstructionError(
            "CORRUPT_ASSET",
            f"Checkpoint payload file for segment '{segment_id}' is missing.",
            details={"reason": "MISSING_CHECKPOINT_PAYLOAD", "segmentId": segment_id},
        )

    file_size = checkpoint_path.stat().st_size
    if file_size == 0:
        raise SurfaceReconstructionError(
            "CORRUPT_ASSET",
            f"Non-empty segment '{segment_id}' has a zero-byte checkpoint payload file.",
            details={"reason": "TRUNCATED_PAYLOAD", "segmentId": segment_id},
        )

    try:
        info = validate_mask_checkpoint_manifest(manifest, file_size)
    except MaskCodecError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details={**(exc.details or {}), "segmentId": segment_id},
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    bbox = info["bbox"]
    assert bbox is not None
    x0, x1, y0, y1, z0, z1 = [int(v) for v in bbox]
    lx = int(info["lx"])
    ly = int(info["ly"])
    lz = int(info["lz"])
    row_stride_bytes = int(info["row_stride_bytes"])
    codec = str(info["codec"])
    chunks: list[dict[str, Any]] = info["chunks"]
    zstd_decompressor = zstd.ZstdDecompressor() if codec == "zstd" else None

    valid_tail_bits = lx % 8
    tail_invalid_mask = (
        np.uint8((~((1 << valid_tail_bits) - 1)) & 0xFF)
        if valid_tail_bits != 0
        else np.uint8(0)
    )

    cropped = np.zeros((lz, ly, lx), dtype=np.uint8)
    with open(checkpoint_path, "rb") as handle:
        with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            for chunk_entry in chunks:
                if is_cancelled is not None and is_cancelled():
                    raise SurfaceReconstructionError(
                        "CANCELLED",
                        f"spatial.reconstruct was cancelled at chunk {chunk_entry['chunkIndex']} of segment '{segment_id}'.",
                        details={
                            "reason": "CANCELLED_AT_CHUNK_BOUNDARY",
                            "segmentId": segment_id,
                            "chunkIndex": chunk_entry["chunkIndex"],
                        },
                        retryable=False,
                    )
                offset = int(chunk_entry["byteOffset"])
                comp_len = int(chunk_entry["compressedByteLength"])
                comp_bytes = mm[offset : offset + comp_len]
                try:
                    raw_chunk = _decompress_and_verify_chunk(
                        comp_bytes,
                        chunk_entry,
                        codec=codec,
                        zstd_decompressor=zstd_decompressor,
                        segment_id=segment_id,
                    )
                except SpatialComputeError as exc:
                    raise SurfaceReconstructionError(
                        exc.code,
                        exc.message,
                        details=exc.details,
                        retryable=exc.retryable,
                        suggestions=exc.suggestions,
                    ) from exc

                lz_s = int(chunk_entry["localZStart"])
                lz_e = int(chunk_entry["localZEnd"])
                chunk_depth = lz_e - lz_s
                packed = np.frombuffer(raw_chunk, dtype=np.uint8).reshape(
                    (chunk_depth, ly, row_stride_bytes)
                )
                if valid_tail_bits != 0 and np.any(packed[:, :, -1] & tail_invalid_mask):
                    raise SurfaceReconstructionError(
                        "CORRUPT_ASSET",
                        f"Segment '{segment_id}' chunk {chunk_entry['chunkIndex']} contains non-zero trailing row padding bits.",
                        details={
                            "reason": "INVALID_ROW_PADDING_BITS",
                            "segmentId": segment_id,
                            "chunkIndex": chunk_entry["chunkIndex"],
                        },
                    )
                unpacked = np.unpackbits(packed, axis=2, count=lx, bitorder="little")
                cropped[lz_s:lz_e, :, :] = unpacked

    voxel_count = int(np.count_nonzero(cropped))
    declared_voxels = manifest.get("voxelCount")
    if _is_strict_int(declared_voxels) and declared_voxels != voxel_count:
        raise SurfaceReconstructionError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' decoded {voxel_count} voxels, disagreeing with manifest voxelCount {declared_voxels}.",
            details={
                "reason": "VOXEL_COUNT_MISMATCH",
                "segmentId": segment_id,
                "countedVoxels": voxel_count,
                "declaredVoxels": declared_voxels,
            },
        )

    if voxel_count == 0:
        return None, None, 0

    # Tighten local crop to active voxels in case checkpoint bbox contained empty margin
    z_idx = np.flatnonzero(np.any(cropped, axis=(1, 2)))
    y_idx = np.flatnonzero(np.any(cropped, axis=(0, 2)))
    x_idx = np.flatnonzero(np.any(cropped, axis=(0, 1)))
    tz0, tz1 = int(z_idx[0]), int(z_idx[-1]) + 1
    ty0, ty1 = int(y_idx[0]), int(y_idx[-1]) + 1
    tx0, tx1 = int(x_idx[0]), int(x_idx[-1]) + 1

    tight_crop = np.ascontiguousarray(cropped[tz0:tz1, ty0:ty1, tx0:tx1], dtype=np.uint8)
    tight_bbox = (x0 + tx0, x0 + tx1, y0 + ty0, y0 + ty1, z0 + tz0, z0 + tz1)
    return tight_crop, tight_bbox, voxel_count


def _validate_output_mesh(
    *,
    is_empty: bool,
    points_f64: np.ndarray,
    normals_f32: np.ndarray,
    triangles_u32: np.ndarray,
    degenerate_count: int,
    bounds_lps: list[float] | None,
    surface_area_mm2: float,
    enclosed_volume_mm3: float,
) -> None:
    """Strictly validate reconstructed mesh before staging any output file."""
    if _should_inject_invalid_output():
        raise SurfaceReconstructionError(
            "WORKER_FAILED",
            "Reconstructed surface failed output geometry validation (injected invalid mesh check).",
            details={"reason": "INVALID_OUTPUT_MESH", "injected": True},
        )

    vertex_count = int(points_f64.shape[0])
    triangle_count = int(triangles_u32.shape[0])

    if normals_f32.shape != (vertex_count, 3):
        raise SurfaceReconstructionError(
            "WORKER_FAILED",
            "Output mesh normal array shape does not match vertex count.",
            details={"reason": "INVALID_OUTPUT_MESH"},
        )

    if vertex_count > 0:
        if not np.all(np.isfinite(points_f64)):
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "Output mesh contains non-finite (NaN/Inf) vertex coordinates.",
                details={"reason": "NON_FINITE_VERTICES"},
            )
        if not np.all(np.isfinite(normals_f32)):
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "Output mesh contains non-finite (NaN/Inf) vertex normals.",
                details={"reason": "NON_FINITE_NORMALS"},
            )

    if triangle_count > 0:
        if vertex_count == 0 or int(np.max(triangles_u32)) >= vertex_count:
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "Output mesh contains out-of-range triangle vertex indices.",
                details={"reason": "INVALID_TRIANGLE_INDICES"},
            )

    if degenerate_count > 0:
        raise SurfaceReconstructionError(
            "WORKER_FAILED",
            f"Output mesh still contains {degenerate_count} degenerate triangle(s) after cleaning.",
            details={
                "reason": "DEGENERATE_TRIANGLES_REMAINING",
                "degenerateTriangleCount": degenerate_count,
            },
        )

    if not math.isfinite(surface_area_mm2) or surface_area_mm2 < 0.0:
        raise SurfaceReconstructionError(
            "WORKER_FAILED",
            "Output mesh surface area is non-finite or negative.",
            details={"reason": "INVALID_MESH_METRICS"},
        )
    if not math.isfinite(enclosed_volume_mm3) or enclosed_volume_mm3 < 0.0:
        raise SurfaceReconstructionError(
            "WORKER_FAILED",
            "Output mesh enclosed volume is non-finite or negative.",
            details={"reason": "INVALID_MESH_METRICS"},
        )

    if not is_empty:
        if vertex_count == 0 or triangle_count == 0:
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "Non-empty mask produced an empty surface mesh (0 vertices or 0 triangles).",
                details={
                    "reason": "EMPTY_MESH_FOR_NON_EMPTY_MASK",
                    "vertexCount": vertex_count,
                    "triangleCount": triangle_count,
                },
            )
        if (
            bounds_lps is None
            or len(bounds_lps) != 6
            or not all(_is_finite_number(v) for v in bounds_lps)
            or bounds_lps[0] > bounds_lps[1]
            or bounds_lps[2] > bounds_lps[3]
            or bounds_lps[4] > bounds_lps[5]
        ):
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "Output mesh produced invalid LPS bounding box.",
                details={"reason": "INVALID_BOUNDS_LPS"},
            )
        if surface_area_mm2 <= 0.0:
            raise SurfaceReconstructionError(
                "WORKER_FAILED",
                "Non-empty output mesh has zero surface area.",
                details={"reason": "ZERO_SURFACE_AREA"},
            )


def run_spatial_reconstruct_operation(
    raw_payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Execute worker operation `spatial.reconstruct` over a pinned read-only D05 mask checkpoint."""

    def _log(line: str) -> None:
        if emit_stderr is not None:
            emit_stderr(line)

    def _progress(pct: int, phase: str, message: str) -> None:
        if emit_progress is not None:
            emit_progress(max(0, min(100, int(pct))), phase, message)

    if not isinstance(raw_payload, dict):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "spatial.reconstruct payload must be a JSON object.",
        )

    try:
        check_schema_version(raw_payload)
    except GeometryValidationError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    source_seg = raw_payload.get("sourceSegmentation")
    if (
        not isinstance(source_seg, dict)
        or not isinstance(source_seg.get("id"), str)
        or not source_seg["id"].strip()
        or not _is_strict_int(source_seg.get("revision"))
        or source_seg["revision"] < 1
    ):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "spatial.reconstruct requires sourceSegmentation { id, revision >= 1 }.",
            details={"field": "sourceSegmentation"},
        )
    source_seg_ref = {
        "id": sanitize_public_text(source_seg["id"].strip(), "segmentation"),
        "revision": int(source_seg["revision"]),
    }

    mesh_role = raw_payload.get("meshRole", "formal")
    if mesh_role not in ("formal", "preview"):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            'meshRole must be "formal" or "preview".',
            details={"field": "meshRole"},
        )

    smoothing_iterations = raw_payload.get("smoothingIterations", 0)
    if not _is_strict_int(smoothing_iterations) or not (0 <= smoothing_iterations <= 100):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "smoothingIterations must be an integer between 0 and 100.",
            details={"field": "smoothingIterations"},
        )

    smoothing_pass_band = raw_payload.get("smoothingPassBand", 0.1)
    if not _is_finite_number(smoothing_pass_band) or not (0.0 < float(smoothing_pass_band) <= 2.0):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "smoothingPassBand must be a finite number in (0, 2].",
            details={"field": "smoothingPassBand"},
        )
    smoothing_pass_band_f = float(smoothing_pass_band)

    decimation_target_reduction = raw_payload.get("decimationTargetReduction", 0.0)
    if not _is_finite_number(decimation_target_reduction) or not (
        0.0 <= float(decimation_target_reduction) <= 0.9
    ):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "decimationTargetReduction must be a finite number in [0, 0.9].",
            details={"field": "decimationTargetReduction"},
        )
    decimation_f = float(decimation_target_reduction)

    include_vtp = raw_payload.get("includeVtp", True)
    include_browser_binary = raw_payload.get("includeBrowserBinary", True)
    if not isinstance(include_vtp, bool) or not isinstance(include_browser_binary, bool):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "includeVtp and includeBrowserBinary must be booleans.",
        )

    # 1. Validate standardized regular patient LPS mm invertible grid
    try:
        validated_grid, affine_4x4, det, voxel_volume_mm3 = _validate_standardized_regular_grid(
            raw_payload.get("grid")
        )
    except SpatialComputeError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated_grid["dimensionsXYZ"]]
    frame_id = str(validated_grid["spatial"]["frameId"])
    linear_3x3 = affine_4x4[:3, :3]
    origin_lps = affine_4x4[:3, 3]
    det_sign = 1 if det > 0.0 else -1

    # 2. Validate segment identity & binary representation
    raw_seg_id = raw_payload.get("segmentId")
    if not isinstance(raw_seg_id, str) or not raw_seg_id.strip():
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "spatial.reconstruct requires a non-empty segmentId.",
            details={"field": "segmentId"},
        )
    segment_id = sanitize_public_text(raw_seg_id.strip(), "segment")

    segment_number = raw_payload.get("segmentNumber")
    if not _is_strict_int(segment_number) or segment_number < 1:
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "segmentNumber must be an integer >= 1.",
            details={"field": "segmentNumber"},
        )

    raw_label = raw_payload.get("label")
    if not isinstance(raw_label, str) or not raw_label.strip():
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "label must be a non-empty string.",
            details={"field": "label"},
        )
    label = sanitize_public_text(raw_label.strip(), f"Segment_{segment_number}")

    manifest = raw_payload.get("checkpointManifest")
    if not isinstance(manifest, dict):
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "checkpointManifest must be a JSON object.",
            details={"field": "checkpointManifest"},
        )

    try:
        _validate_binary_mask_representation(
            top_segmentation_type=raw_payload.get("segmentationType"),
            seg_entry=raw_payload,
            manifest=manifest,
            segment_id=segment_id,
        )
        _assert_segment_grid_matches(
            validated_grid,
            affine_4x4,
            manifest,
            segment_id,
        )
    except SpatialComputeError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    source_logical_sha = raw_payload.get("sourceLogicalMaskSha256")
    if not isinstance(source_logical_sha, str) or len(source_logical_sha) != 64:
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "sourceLogicalMaskSha256 must be a 64-character SHA-256 hex digest.",
            details={"field": "sourceLogicalMaskSha256"},
        )
    if manifest.get("logicalMaskSha256") != source_logical_sha:
        raise SurfaceReconstructionError(
            "CORRUPT_ASSET",
            f"Segment '{segment_id}' checkpoint manifest logicalMaskSha256 does not match sourceLogicalMaskSha256.",
            details={"reason": "LOGICAL_DIGEST_MISMATCH", "segmentId": segment_id},
        )

    # 3. Validate sandboxed input & output roots
    allowed_root = raw_payload.get("allowedRoot")
    allowed_input_root = raw_payload.get("allowedInputRoot")
    allowed_output_root = raw_payload.get("allowedOutputRoot")

    output_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_output_root, str) and allowed_output_root.strip():
        output_extra_roots.append(("allowedOutputRoot", allowed_output_root.strip()))

    input_extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if isinstance(allowed_input_root, str) and allowed_input_root.strip():
        input_extra_roots.append(("allowedInputRoot", allowed_input_root.strip()))

    raw_output_dir = raw_payload.get("outputDir")
    if not isinstance(raw_output_dir, str) or not raw_output_dir.strip():
        raise SurfaceReconstructionError(
            "INVALID_ARGUMENT",
            "spatial.reconstruct requires a non-empty outputDir.",
            details={"field": "outputDir"},
        )
    try:
        output_dir = _resolve_authorized_path(
            raw_output_dir,
            allowed_root=allowed_root,
            label="outputDir",
            extra_roots=output_extra_roots,
        )
    except DicomDecodeError as exc:
        raise SurfaceReconstructionError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    raw_ckpt_path = raw_payload.get("checkpointPayloadPath")
    checkpoint_path: pathlib.Path | None = None
    if raw_ckpt_path is not None:
        if not isinstance(raw_ckpt_path, str) or not raw_ckpt_path.strip():
            raise SurfaceReconstructionError(
                "INVALID_ARGUMENT",
                "checkpointPayloadPath must be a non-empty string or null.",
                details={"field": "checkpointPayloadPath"},
            )
        try:
            checkpoint_path = _resolve_authorized_path(
                raw_ckpt_path,
                allowed_root=allowed_root,
                label="checkpointPayloadPath",
                extra_roots=input_extra_roots,
            )
        except DicomDecodeError as exc:
            raise SurfaceReconstructionError(
                exc.code,
                exc.message,
                details=exc.details,
                retryable=exc.retryable,
                suggestions=exc.suggestions,
            ) from exc

    # 3b. Pre-allocation resource budget check BEFORE allocating arrays or importing VTK!
    budget_bytes, reserved_interactive_bytes, available_heavy_bytes, _ = (
        resolve_worker_memory_budget(raw_payload.get("limits"))
    )
    estimated_bytes, bbox_dims = estimate_reconstruct_memory_bytes(
        manifest,
        mesh_role=mesh_role,
        decimation_target_reduction=decimation_f,
    )
    if estimated_bytes > available_heavy_bytes:
        raise SurfaceReconstructionError(
            "LIMIT_EXCEEDED",
            (
                f"Pre-allocation memory estimate ({estimated_bytes} bytes) for segment '{segment_id}' "
                f"exceeds available heavy worker budget ({available_heavy_bytes} bytes; "
                f"total={budget_bytes}, reservedInteractive={reserved_interactive_bytes})."
            ),
            details={
                "reason": "RESOURCE_BUDGET_EXCEEDED",
                "segmentId": segment_id,
                "meshRole": mesh_role,
                "estimatedBytes": estimated_bytes,
                "budgetBytes": budget_bytes,
                "reservedInteractiveBytes": reserved_interactive_bytes,
                "availableHeavyBytes": available_heavy_bytes,
                "boundingBoxDimensionsXYZ": bbox_dims,
            },
            retryable=False,
            suggestions=[
                'Use meshRole="preview" or increase decimationTargetReduction (e.g. 0.5) to reduce surface memory footprint.',
                "Restrict reconstruction to a smaller segment or ROI.",
                "Increase worker memory budget (maxMemoryBytes) if workstation RAM permits.",
            ],
        )

    def _check_cancelled(phase: str) -> None:
        if is_cancelled is not None and is_cancelled():
            cleanup_staging_temp_files(output_dir)
            raise SurfaceReconstructionError(
                "CANCELLED",
                f"spatial.reconstruct was cancelled during phase '{phase}'.",
                details={"reason": "CANCELLED_IN_WORKER", "phase": phase, "segmentId": segment_id},
                retryable=False,
            )

    _check_cancelled("initializing")

    step_delay_ms = _resolve_test_step_delay_ms()
    parameters_obj = {
        "smoothingIterations": int(smoothing_iterations),
        "smoothingPassBand": _norm_zero(round(smoothing_pass_band_f, 8)),
        "decimationTargetReduction": _norm_zero(round(decimation_f, 8)),
    }

    _log(
        f"[spatial-worker] spatial.reconstruct start seg={source_seg_ref['id']}@{source_seg_ref['revision']} "
        f"segment={segment_id} role={mesh_role} smooth={smoothing_iterations} decimate={decimation_f:.4g} "
        f"estBytes={estimated_bytes} availBytes={available_heavy_bytes}"
    )
    _progress(
        0,
        "initializing",
        f"Decoding D05 mask checkpoint for {segment_id} ({nx}x{ny}x{nz}).",
    )

    if step_delay_ms > 0:
        time.sleep(step_delay_ms / 1000.0)
        _check_cancelled("initializing")

    # 4. Decode tight cropped binary mask from read-only mmap D05 checkpoint
    try:
        cropped, tight_bbox, mask_voxel_count = _decode_cropped_mask_readonly_mmap(
            manifest=manifest,
            checkpoint_path=checkpoint_path,
            segment_id=segment_id,
            nx=nx,
            ny=ny,
            nz=nz,
            is_cancelled=is_cancelled,
        )
    except SurfaceReconstructionError as exc:
        if exc.code == "CANCELLED":
            cleanup_staging_temp_files(output_dir)
        raise

    _check_cancelled("decoded")

    # Lazy-import VTK only after validation, budget check, and cancellation check pass!
    import vtk
    from vtkmodules.util import numpy_support

    _apply_vtk_thread_limit(vtk)
    vtk_version = str(vtk.vtkVersion.GetVTKVersion())

    source_mask_volume_mm3 = _norm_zero(round(mask_voxel_count * voxel_volume_mm3, 6))
    source_mask_volume_ml = _norm_zero(round((mask_voxel_count * voxel_volume_mm3) / 1000.0, 6))

    # 5. Extract & filter surface via VTK Flying Edges 3D (or handle empty segment cleanly)
    crop_geometry: dict[str, Any] | None = None
    raw_degenerate_count = 0
    final_degenerate_count = 0
    bounds_lps: list[float] | None = None
    surface_area_mm2 = 0.0
    mesh_enclosed_volume_mm3 = 0.0

    if cropped is None or tight_bbox is None or mask_voxel_count == 0:
        is_empty = True
        final_poly = vtk.vtkPolyData()
        final_pts_f64 = np.zeros((0, 3), dtype=np.float64)
        final_normals_f32 = np.zeros((0, 3), dtype="<f4")
        final_tris_u32 = np.zeros((0, 3), dtype=np.uint32)
        _progress(75, "validating", f"Segment {segment_id} is empty; emitting clean empty mesh.")
    else:
        is_empty = False
        x0, x1, y0, y1, z0, z1 = tight_bbox
        touched_boundary = bool(
            x0 == 0 or y0 == 0 or z0 == 0 or x1 == nx or y1 == ny or z1 == nz
        )
        pad = SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS
        lx_crop = x1 - x0
        ly_crop = y1 - y0
        lz_crop = z1 - z0
        crop_voxels = lx_crop * ly_crop * lz_crop
        preview_stride = 1
        if mesh_role == "preview" and crop_voxels > 8_000_000:
            preview_stride = max(2, int(math.ceil((crop_voxels / 2_500_000.0) ** (1.0 / 3.0))))

        if preview_stride > 1:
            # Exact authoritative source_mask_volume_mm3 / ml were already computed from full-res `cropped`.
            # Block-downsample only the preview marching-cubes grid while preserving exact patient LPS coordinates.
            rz = (preview_stride - (lz_crop % preview_stride)) % preview_stride
            ry = (preview_stride - (ly_crop % preview_stride)) % preview_stride
            rx = (preview_stride - (lx_crop % preview_stride)) % preview_stride
            aligned = (
                np.pad(cropped, ((0, rz), (0, ry), (0, rx)), mode="constant", constant_values=0)
                if (rz or ry or rx)
                else cropped
            )
            cz = aligned.shape[0] // preview_stride
            cy = aligned.shape[1] // preview_stride
            cx = aligned.shape[2] // preview_stride
            blocks = aligned.reshape(cz, preview_stride, cy, preview_stride, cx, preview_stride)
            coarse_bool = blocks.mean(axis=(1, 3, 5)) >= 0.5
            if not np.any(coarse_bool):
                coarse_bool = blocks.max(axis=(1, 3, 5)) > 0
            surface_grid = coarse_bool.astype(np.uint8)
            padded = np.ascontiguousarray(
                np.pad(surface_grid, pad_width=pad, mode="constant", constant_values=0),
                dtype=np.uint8,
            )
            surface_offset_ijk = [
                x0 - preview_stride * pad + (preview_stride - 1) * 0.5,
                y0 - preview_stride * pad + (preview_stride - 1) * 0.5,
                z0 - preview_stride * pad + (preview_stride - 1) * 0.5,
            ]
        else:
            padded = np.ascontiguousarray(
                np.pad(cropped, pad_width=pad, mode="constant", constant_values=0),
                dtype=np.uint8,
            )
            surface_offset_ijk = [float(x0 - pad), float(y0 - pad), float(z0 - pad)]

        p_dz, p_dy, p_dx = padded.shape
        padded_offset = [x0 - pad, y0 - pad, z0 - pad]
        padded_origin_lps = origin_lps + linear_3x3 @ np.array(padded_offset, dtype=np.float64)
        surface_origin_lps = origin_lps + linear_3x3 @ np.array(surface_offset_ijk, dtype=np.float64)

        padded_v2w = affine_4x4.copy()
        padded_v2w[:3, 3] = surface_origin_lps

        col_norms = [float(np.linalg.norm(linear_3x3[:, c])) for c in range(3)]
        direction_3x3 = np.column_stack(
            [linear_3x3[:, c] / col_norms[c] for c in range(3)]
        )
        crop_geometry = {
            "croppedOffsetXYZ": [x0, y0, z0],
            "croppedDimensionsXYZ": [lx_crop, ly_crop, lz_crop],
            "paddedOffsetXYZ": padded_offset,
            "paddedDimensionsXYZ": [lx_crop + 2 * pad, ly_crop + 2 * pad, lz_crop + 2 * pad],
            "padBackgroundVoxels": pad,
            "paddedOriginLPS": _round_list([float(v) for v in padded_origin_lps], 6),
            "spacingMm": _round_list(col_norms, 8),
            "directionMatrix": _round_list([float(v) for v in direction_3x3.ravel(order="C")], 8),
            "affineDeterminantSign": det_sign,
            "touchedGridBoundary": touched_boundary,
        }

        _progress(
            25,
            "extracting",
            f"Running vtkFlyingEdges3D (iso=0.5, pad=1, stride={preview_stride}) on {p_dx}x{p_dy}x{p_dz} local volume.",
        )

        vtk_img = vtk.vtkImageData()
        vtk_img.SetDimensions(p_dx, p_dy, p_dz)
        vtk_img.SetOrigin(0.0, 0.0, 0.0)
        vtk_img.SetSpacing(float(preview_stride), float(preview_stride), float(preview_stride))
        vtk_scalars = numpy_support.numpy_to_vtk(
            padded.ravel(order="C"),
            deep=True,
            array_type=vtk.VTK_UNSIGNED_CHAR,
        )
        vtk_img.GetPointData().SetScalars(vtk_scalars)

        flying_edges = vtk.vtkFlyingEdges3D()
        flying_edges.SetInputData(vtk_img)
        flying_edges.SetValue(0, SPATIAL_RECONSTRUCT_ISOVALUE)
        flying_edges.ComputeNormalsOff()
        flying_edges.ComputeGradientsOff()
        flying_edges.InterpolateAttributesOff()
        flying_edges.Update()

        # Map vertices into patient world LPS mm via exact 4x4 padded_v2w affine
        vtk_mat = vtk.vtkMatrix4x4()
        for r in range(4):
            for c in range(4):
                vtk_mat.SetElement(r, c, float(padded_v2w[r, c]))
        vtk_tf = vtk.vtkTransform()
        vtk_tf.SetMatrix(vtk_mat)

        transform_filter = vtk.vtkTransformFilter()
        transform_filter.SetInputConnection(flying_edges.GetOutputPort())
        transform_filter.SetTransform(vtk_tf)
        transform_filter.SetOutputPointsPrecision(vtk.vtkAlgorithm.DOUBLE_PRECISION)
        transform_filter.Update()
        world_poly = transform_filter.GetPolyDataOutput()

        # Restore right-handed outward triangle winding when affine has negative determinant
        if det_sign < 0:
            reverse_sense = vtk.vtkReverseSense()
            reverse_sense.SetInputData(world_poly)
            reverse_sense.ReverseCellsOn()
            reverse_sense.ReverseNormalsOff()
            reverse_sense.Update()
            world_poly = reverse_sense.GetOutput()

        raw_pts, raw_tris = _extract_triangles_from_polydata(world_poly)
        raw_degenerate_count = int(np.count_nonzero(_count_degenerate_triangles(raw_pts, raw_tris)))

        _progress(55, "filtering", "Cleaning topology and applying requested surface filters.")
        if step_delay_ms > 0:
            time.sleep(step_delay_ms / 1000.0)
        _check_cancelled("filtering")

        if hasattr(vtk, "vtkStaticCleanPolyData"):
            cleaner = vtk.vtkStaticCleanPolyData()
            cleaner.SetInputData(world_poly)
            cleaner.ToleranceIsAbsoluteOn()
            cleaner.SetAbsoluteTolerance(1e-6)
            if hasattr(cleaner, "ConvertLinesToPointsOff"):
                cleaner.ConvertLinesToPointsOff()
            if hasattr(cleaner, "ConvertPolysToLinesOff"):
                cleaner.ConvertPolysToLinesOff()
            if hasattr(cleaner, "ConvertStripsToPolysOff"):
                cleaner.ConvertStripsToPolysOff()
            cleaner.Update()
        else:
            cleaner = vtk.vtkCleanPolyData()
            cleaner.SetInputData(world_poly)
            cleaner.PointMergingOn()
            cleaner.ToleranceIsAbsoluteOn()
            cleaner.SetAbsoluteTolerance(1e-6)
            cleaner.ConvertLinesToPointsOff()
            cleaner.ConvertPolysToLinesOff()
            cleaner.ConvertStripsToPolysOff()
            cleaner.Update()

        triangulator = vtk.vtkTriangleFilter()
        triangulator.SetInputConnection(cleaner.GetOutputPort())
        triangulator.PassVertsOff()
        triangulator.PassLinesOff()
        triangulator.Update()
        filtered_poly = triangulator.GetOutput()

        if smoothing_iterations > 0:
            smoother = vtk.vtkWindowedSincPolyDataFilter()
            smoother.SetInputData(filtered_poly)
            smoother.SetNumberOfIterations(int(smoothing_iterations))
            smoother.SetPassBand(smoothing_pass_band_f)
            smoother.BoundarySmoothingOff()
            smoother.FeatureEdgeSmoothingOff()
            smoother.NonManifoldSmoothingOn()
            smoother.NormalizeCoordinatesOn()
            smoother.Update()
            filtered_poly = smoother.GetOutput()

        if decimation_f > 0.0:
            decimator = vtk.vtkQuadricDecimation()
            decimator.SetInputData(filtered_poly)
            decimator.SetTargetReduction(decimation_f)
            decimator.VolumePreservationOn()
            decimator.Update()
            tri_post = vtk.vtkTriangleFilter()
            tri_post.SetInputConnection(decimator.GetOutputPort())
            tri_post.PassVertsOff()
            tri_post.PassLinesOff()
            tri_post.Update()
            filtered_poly = tri_post.GetOutput()

        cleaned_poly = _filter_non_degenerate_polydata(filtered_poly)

        normals_filter = vtk.vtkPolyDataNormals()
        normals_filter.SetInputData(cleaned_poly)
        normals_filter.ComputePointNormalsOn()
        normals_filter.ComputeCellNormalsOff()
        normals_filter.SplittingOff()
        normals_filter.ConsistencyOn()
        normals_filter.AutoOrientNormalsOn()
        normals_filter.NonManifoldTraversalOn()
        normals_filter.Update()
        final_poly = normals_filter.GetOutput()

        final_pts_f64, final_tris_u32 = _extract_triangles_from_polydata(final_poly)
        final_degenerate_count = int(
            np.count_nonzero(_count_degenerate_triangles(final_pts_f64, final_tris_u32))
        )

        vtk_normals = final_poly.GetPointData().GetNormals()
        if vtk_normals is not None and vtk_normals.GetNumberOfTuples() == final_pts_f64.shape[0]:
            final_normals_f32 = np.ascontiguousarray(
                numpy_support.vtk_to_numpy(vtk_normals),
                dtype="<f4",
            ).reshape((-1, 3))
        else:
            final_normals_f32 = np.zeros((final_pts_f64.shape[0], 3), dtype="<f4")
            if final_normals_f32.shape[0] > 0:
                final_normals_f32[:, 2] = 1.0

        mass_props = vtk.vtkMassProperties()
        mass_props.SetInputData(final_poly)
        mass_props.Update()
        raw_vol = float(mass_props.GetVolume()) if final_tris_u32.shape[0] > 0 else 0.0
        raw_area = float(mass_props.GetSurfaceArea()) if final_tris_u32.shape[0] > 0 else 0.0
        mesh_enclosed_volume_mm3 = raw_vol if math.isfinite(raw_vol) and raw_vol >= 0.0 else 0.0
        surface_area_mm2 = raw_area if math.isfinite(raw_area) and raw_area >= 0.0 else 0.0

        if final_pts_f64.shape[0] > 0:
            min_lps = np.min(final_pts_f64, axis=0)
            max_lps = np.max(final_pts_f64, axis=0)
            bounds_lps = [
                _norm_zero(round(float(min_lps[0]), 6)),
                _norm_zero(round(float(max_lps[0]), 6)),
                _norm_zero(round(float(min_lps[1]), 6)),
                _norm_zero(round(float(max_lps[1]), 6)),
                _norm_zero(round(float(min_lps[2]), 6)),
                _norm_zero(round(float(max_lps[2]), 6)),
            ]

        _progress(80, "validating", "Validating reconstructed mesh geometry and bounds.")

    # 6. Strict output validation BEFORE staging any file
    _validate_output_mesh(
        is_empty=is_empty,
        points_f64=final_pts_f64,
        normals_f32=final_normals_f32,
        triangles_u32=final_tris_u32,
        degenerate_count=final_degenerate_count,
        bounds_lps=bounds_lps,
        surface_area_mm2=surface_area_mm2,
        enclosed_volume_mm3=mesh_enclosed_volume_mm3,
    )

    vertices_f32 = np.ascontiguousarray(final_pts_f64, dtype="<f4")
    indices_u32 = np.ascontiguousarray(final_tris_u32, dtype="<u4")
    surface_sha256 = _compute_surface_sha256(vertices_f32.tobytes(), indices_u32.tobytes())

    _check_cancelled("staging")

    # 7. Atomically stage validated VTP + MSBG binary + manifest into outputDir
    output_dir.mkdir(parents=True, exist_ok=True)
    staged_vtp_name: str | None = None
    staged_vtp_sha: str | None = None
    staged_vtp_len: int | None = None
    if include_vtp:
        vtp_sha, vtp_len = _write_vtp_atomic(output_dir / STAGED_VTP_FILENAME, final_poly)
        staged_vtp_name = STAGED_VTP_FILENAME
        staged_vtp_sha = vtp_sha
        staged_vtp_len = vtp_len

    staged_bin_name: str | None = None
    staged_bin_sha: str | None = None
    staged_bin_len: int | None = None
    if include_browser_binary:
        binary_bytes = pack_surface_binary_geometry(vertices_f32, final_normals_f32, indices_u32)
        staged_bin_sha = _atomic_write_bytes(output_dir / STAGED_BINARY_FILENAME, binary_bytes)
        staged_bin_name = STAGED_BINARY_FILENAME
        staged_bin_len = len(binary_bytes)

    computed_at = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    result_doc: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "meshRole": mesh_role,
        "segmentId": segment_id,
        "segmentNumber": int(segment_number),
        "label": label,
        "frameId": frame_id,
        "unit": "mm",
        "coordinateSystem": "LPS",
        "algorithmId": SPATIAL_RECONSTRUCT_ALGORITHM_ID,
        "algorithmVersion": SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
        "vtkVersion": vtk_version,
        "isovalue": SPATIAL_RECONSTRUCT_ISOVALUE,
        "boundaryPadVoxels": SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
        "parameters": parameters_obj,
        "isEmpty": is_empty,
        "vertexCount": int(final_pts_f64.shape[0]),
        "triangleCount": int(final_tris_u32.shape[0]),
        "rawDegenerateTriangleCount": raw_degenerate_count,
        "degenerateTriangleCount": final_degenerate_count,
        "boundsLPS": bounds_lps,
        "cropGeometry": crop_geometry,
        "surfaceAreaMm2": _norm_zero(round(surface_area_mm2, 6)),
        "meshEnclosedVolumeMm3": _norm_zero(round(mesh_enclosed_volume_mm3, 6)),
        "sourceMaskVoxelCount": mask_voxel_count,
        "sourceMaskVolumeMm3": source_mask_volume_mm3,
        "sourceMaskVolumeMl": source_mask_volume_ml,
        "sourceLogicalMaskSha256": source_logical_sha,
        "volumeMeasurementNote": VOLUME_MEASUREMENT_NOTE,
        "surfaceSha256": surface_sha256,
        "stagedVtpFileName": staged_vtp_name,
        "stagedVtpSha256": staged_vtp_sha,
        "stagedVtpByteLength": staged_vtp_len,
        "stagedBinaryFileName": staged_bin_name,
        "stagedBinarySha256": staged_bin_sha,
        "stagedBinaryByteLength": staged_bin_len,
        "computedAt": computed_at,
    }

    manifest_bytes = json.dumps(result_doc, indent=2, sort_keys=True).encode("utf-8")
    manifest_sha = _atomic_write_bytes(output_dir / STAGED_MANIFEST_FILENAME, manifest_bytes)
    result_doc["stagedManifestFileName"] = STAGED_MANIFEST_FILENAME
    result_doc["stagedManifestSha256"] = manifest_sha
    result_doc["stagedManifestByteLength"] = len(manifest_bytes)

    _progress(
        100,
        "staged",
        f"Reconstructed {segment_id} ({result_doc['vertexCount']} verts, {result_doc['triangleCount']} tris).",
    )
    _log(
        f"[spatial-worker] spatial.reconstruct done seg={source_seg_ref['id']}@{source_seg_ref['revision']} "
        f"segment={segment_id} verts={result_doc['vertexCount']} tris={result_doc['triangleCount']} "
        f"surfaceSha256={surface_sha256[:12]}"
    )

    return result_doc
