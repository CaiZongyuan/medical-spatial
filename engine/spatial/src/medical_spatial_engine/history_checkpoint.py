"""Patch-chain replay, auditable undo/redo patch application, diff/restore, and D05 checkpoint compaction.

Implements Medical Spatial MS-21 (ANN-01.b, docs/plan.md §5.5, §7.2–7.3; Decisions D05, T3):
- Reversible per-object XOR patch application with global half-open bboxIjk, pre-value and
  post-value digest verification, and optimal rle-xor vs bitmap-xor encoding.
- Exact voxel-level verification across bbox expansion, full-object erase (non-empty -> empty),
  empty-object paint (empty -> non-empty), and overlapping-edge edits.
- Forward XOR patch-chain replay from an intact immutable D05 checkpoint with per-step and
  final per-slice + object digest verification and real wall-clock replay timing.
- Fault-tolerant recovery when a checkpoint chunk on disk is corrupted (bit-flip / truncated)
  or a compaction write is interrupted mid-flight: detects CORRUPT_ASSET with explicit chunk
  diagnostics, refuses broken checkpoints, and falls back along the intact older checkpoint
  + XOR patch chain with 100% matching digests.
"""

from __future__ import annotations

import datetime
import hashlib
import math
import pathlib
import time
from collections.abc import Callable
from typing import Any

import numpy as np

from .annotation import (
    AnnotationError,
    _classify_overlap_relation,
    _compute_segmentation_logical_digest,
    _decode_segment_full_mask,
    _logical_mask_sha256_from_slice_digests,
    decode_xor_patch,
    encode_optimal_xor_patch,
)
from .dicom_decode import (
    _atomic_write_bytes,
    _norm_zero,
    _resolve_authorized_path,
)
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    SCHEMA_VERSION,
    GeometryValidationError,
    check_schema_version,
    validate_regular_grid,
)
from .mask_codec import (
    DEFAULT_MASK_CHUNK_DEPTH_Z,
    DEFAULT_MASK_CODEC,
    DEFAULT_MASK_COMPRESSION_LEVEL,
    MaskCheckpointReader,
    MaskCodecError,
    encode_mask_checkpoint,
)
from .seg_import import (
    compute_canonical_slice_digest,
    compute_collection_content_digest_sha256,
    compute_object_digest_sha256,
    compute_slice_digests_and_logical_sha256,
)


def _utc_now_iso() -> str:
    return (
        datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _canonical_grid_and_voxel_vol(regular_grid: dict[str, Any]) -> tuple[dict[str, Any], int, int, int, float]:
    try:
        validated = validate_regular_grid(regular_grid)
    except GeometryValidationError as exc:
        raise AnnotationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    nx, ny, nz = [int(v) for v in validated["dimensionsXYZ"]]
    v2w = np.array(validated["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    det = float(np.linalg.det(v2w[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise AnnotationError(
            "SPATIAL_MISMATCH",
            "RegularGrid voxelToWorld affine matrix is singular.",
            details={"reason": "SINGULAR_AFFINE"},
        )
    canonical_grid = {
        **regular_grid,
        "dimensionsXYZ": [nx, ny, nz],
        "voxelToWorld": [_norm_zero(float(v)) for v in validated["voxelToWorld"]],
    }
    return canonical_grid, nx, ny, nz, abs(det)


def _tight_bbox_ijk(mask_zyx: np.ndarray) -> list[int] | None:
    z_occ = np.flatnonzero(mask_zyx.any(axis=(1, 2)))
    if z_occ.size == 0:
        return None
    z0, z1 = int(z_occ[0]), int(z_occ[-1]) + 1
    z_slab = mask_zyx[z0:z1]
    y_occ = np.flatnonzero(z_slab.any(axis=(0, 2)))
    y0, y1 = int(y_occ[0]), int(y_occ[-1]) + 1
    zy_slab = z_slab[:, y0:y1, :]
    x_occ = np.flatnonzero(zy_slab.any(axis=(0, 1)))
    x0, x1 = int(x_occ[0]), int(x_occ[-1]) + 1
    return [x0, x1, y0, y1, z0, z1]


def _object_digest_matches(
    computed_obj_digest: str,
    logical_sha: str,
    expected_obj_digest: str | None,
) -> bool:
    if not expected_obj_digest:
        return True
    if computed_obj_digest == expected_obj_digest:
        return True
    # Compatibility with initial NIfTI segmentation payloads whose objectDigestSha256 aliases logicalMaskSha256
    if logical_sha == expected_obj_digest:
        return True
    return False


def _read_verified_patch_bytes(
    patch_payload_path: str | pathlib.Path,
    expected_sha256: str | None,
    *,
    allowed_root: str | pathlib.Path | None,
    allowed_input_root: str | pathlib.Path | None,
) -> bytes:
    extra_roots: list[tuple[str, str | pathlib.Path]] = []
    if allowed_input_root is not None:
        extra_roots.append(("allowedInputRoot", allowed_input_root))
    resolved = _resolve_authorized_path(
        patch_payload_path,
        allowed_root=allowed_root,
        label="patchPayloadPath",
        extra_roots=extra_roots or None,
    )
    if not resolved.exists() or not resolved.is_file():
        raise AnnotationError(
            "CORRUPT_ASSET",
            "XOR patch asset file is missing from immutable storage.",
            details={"reason": "MISSING_PATCH_ASSET"},
        )
    data = resolved.read_bytes()
    if expected_sha256:
        actual_sha = hashlib.sha256(data).hexdigest()
        if actual_sha != expected_sha256:
            raise AnnotationError(
                "CORRUPT_ASSET",
                "XOR patch asset SHA-256 verification failed.",
                details={
                    "reason": "PATCH_CHECKSUM_MISMATCH",
                    "expectedSha256": expected_sha256,
                    "actualSha256": actual_sha,
                },
            )
    return data


def apply_xor_patch_to_mask(
    mask_zyx: np.ndarray,
    patch_bytes: bytes | bytearray | memoryview,
    patch_bbox_ijk: list[int] | tuple[int, int, int, int, int, int],
) -> tuple[np.ndarray, dict[str, Any]]:
    """Apply an encoded rle-xor or bitmap-xor patch onto a 3D [z, y, x] binary mask.

    Returns (after_mask_zyx, stats) where stats contains encoding, addedVoxels, removedVoxels,
    netDeltaVoxels, changedSlices, and tight bboxIjk.
    """
    if mask_zyx.ndim != 3:
        raise AnnotationError("INVALID_ARGUMENT", "mask_zyx must be a 3D [z, y, x] array.")
    nz, ny, nx = mask_zyx.shape

    if len(patch_bbox_ijk) != 6:
        raise AnnotationError(
            "INVALID_ARGUMENT",
            "patch bboxIjk must contain 6 integers [x0, x1, y0, y1, z0, z1].",
        )
    px0, px1, py0, py1, pz0, pz1 = [int(v) for v in patch_bbox_ijk]
    if not (0 <= px0 < px1 <= nx and 0 <= py0 < py1 <= ny and 0 <= pz0 < pz1 <= nz):
        raise AnnotationError(
            "CORRUPT_ASSET",
            f"Patch bboxIjk {[px0, px1, py0, py1, pz0, pz1]} exceeds mask dimensions {[nx, ny, nz]}.",
            details={"reason": "PATCH_BBOX_OUT_OF_BOUNDS"},
        )

    lx, ly, lz = px1 - px0, py1 - py0, pz1 - pz0
    encoding, xor_crop = decode_xor_patch(patch_bytes, (lx, ly, lz))

    after_mask = mask_zyx.copy()
    before_crop = after_mask[pz0:pz1, py0:py1, px0:px1]
    after_crop = np.bitwise_xor(before_crop, xor_crop)

    added_voxels = int(np.count_nonzero((before_crop == 0) & (after_crop == 1)))
    removed_voxels = int(np.count_nonzero((before_crop == 1) & (after_crop == 0)))
    net_delta = added_voxels - removed_voxels

    after_mask[pz0:pz1, py0:py1, px0:px1] = after_crop

    changed_local_z = np.flatnonzero(np.any(xor_crop, axis=(1, 2))).tolist()
    changed_slices = [int(pz0 + lz_i) for lz_i in changed_local_z]

    return after_mask, {
        "encoding": encoding,
        "addedVoxels": added_voxels,
        "removedVoxels": removed_voxels,
        "netDeltaVoxels": net_delta,
        "changedSlices": changed_slices,
        "bboxIjk": _tight_bbox_ijk(after_mask),
    }


def replay_segment_patch_chain(
    *,
    regular_grid: dict[str, Any],
    anchor_segment: dict[str, Any],
    patches: list[dict[str, Any]],
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
) -> dict[str, Any]:
    """Replay an ordered chain of XOR patches forward from an intact immutable D05 checkpoint.

    Verifies pre-value and post-value digests at every single step, recomputing only changed
    slice digests per step, and returns the reconstructed mask, digests, and exact timing.
    """
    t0 = time.perf_counter()
    canonical_grid, nx, ny, nz, _ = _canonical_grid_and_voxel_vol(regular_grid)

    seg_id = str(anchor_segment["segmentId"])
    seg_num = int(anchor_segment["segmentNumber"])
    seg_label = str(anchor_segment["label"])
    category = anchor_segment.get("segmentedPropertyCategory")
    prop_type = anchor_segment.get("segmentedPropertyType")

    mask = _decode_segment_full_mask(
        anchor_segment["checkpointIndex"],
        anchor_segment.get("checkpointPayloadPath"),
        allowed_root=allowed_root,
        allowed_input_root=allowed_input_root,
    )

    anchor_slice_digests_raw = list(anchor_segment.get("sliceDigestsSha256") or [])
    if len(anchor_slice_digests_raw) == nz:
        slice_digests = [str(d) for d in anchor_slice_digests_raw]
        logical_sha = _logical_mask_sha256_from_slice_digests(nx, ny, nz, slice_digests)
        # Verify decoded anchor matches declared logical digest
        expected_anchor_logical = str(anchor_segment.get("logicalMaskSha256") or "")
        if expected_anchor_logical and logical_sha != expected_anchor_logical:
            slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask)
    else:
        slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask)

    obj_digest = compute_object_digest_sha256(
        regular_grid=canonical_grid,
        segment_id=seg_id,
        segment_number=seg_num,
        label=seg_label,
        category=category,
        prop_type=prop_type,
        slice_digests=slice_digests,
    )

    total_patch_bytes = 0
    for idx, step in enumerate(patches):
        expected_before_logical = str(step["beforeDigestSha256"])
        expected_after_logical = str(step["afterDigestSha256"])
        expected_before_obj = step.get("beforeObjectDigestSha256")
        expected_after_obj = step.get("afterObjectDigestSha256")

        if logical_sha != expected_before_logical or not _object_digest_matches(
            obj_digest, logical_sha, expected_before_obj
        ):
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Patch chain pre-value digest mismatch at step {idx} (revision {step.get('revision')}) for segment '{seg_id}'.",
                details={
                    "reason": "PRE_VALUE_DIGEST_MISMATCH",
                    "segmentId": seg_id,
                    "stepIndex": idx,
                    "revision": step.get("revision"),
                    "expectedBeforeDigestSha256": expected_before_logical,
                    "actualBeforeDigestSha256": logical_sha,
                },
            )

        patch_bytes = _read_verified_patch_bytes(
            step["patchPayloadPath"],
            step.get("patchSha256"),
            allowed_root=allowed_root,
            allowed_input_root=allowed_input_root,
        )
        total_patch_bytes += len(patch_bytes)

        mask, stats = apply_xor_patch_to_mask(mask, patch_bytes, step["bboxIjk"])
        for z in stats["changedSlices"]:
            slice_digests[z] = compute_canonical_slice_digest(mask[z])

        logical_sha = _logical_mask_sha256_from_slice_digests(nx, ny, nz, slice_digests)
        obj_digest = compute_object_digest_sha256(
            regular_grid=canonical_grid,
            segment_id=seg_id,
            segment_number=seg_num,
            label=seg_label,
            category=category,
            prop_type=prop_type,
            slice_digests=slice_digests,
        )

        if logical_sha != expected_after_logical or not _object_digest_matches(
            obj_digest, logical_sha, expected_after_obj
        ):
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Patch chain post-value digest mismatch at step {idx} (revision {step.get('revision')}) for segment '{seg_id}'.",
                details={
                    "reason": "POST_VALUE_DIGEST_MISMATCH",
                    "segmentId": seg_id,
                    "stepIndex": idx,
                    "revision": step.get("revision"),
                    "expectedAfterDigestSha256": expected_after_logical,
                    "actualAfterDigestSha256": logical_sha,
                },
            )

    replay_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "mask": mask,
        "sliceDigestsSha256": slice_digests,
        "logicalMaskSha256": logical_sha,
        "objectDigestSha256": obj_digest,
        "voxelCount": int(np.count_nonzero(mask)),
        "bboxIjk": _tight_bbox_ijk(mask),
        "patchesReplayed": len(patches),
        "patchBytesReplayed": total_patch_bytes,
        "replayDurationMs": round(replay_ms, 4),
    }


def decode_or_recover_segment_mask(
    *,
    regular_grid: dict[str, Any],
    segment_spec: dict[str, Any],
    allowed_root: str | pathlib.Path | None = None,
    allowed_input_root: str | pathlib.Path | None = None,
    emit_stderr: Callable[[str], None] | None = None,
    force_recompute_digests: bool = False,
) -> tuple[np.ndarray, list[str], str, str, list[dict[str, Any]], float]:
    """Decode a segment's D05 checkpoint, falling back to an intact older checkpoint + XOR patch chain on CORRUPT_ASSET.

    Returns (mask, slice_digests, logical_sha, object_digest, diagnostics, replay_ms).
    """
    t0 = time.perf_counter()
    canonical_grid, nx, ny, nz, _ = _canonical_grid_and_voxel_vol(regular_grid)
    seg_id = str(segment_spec["segmentId"])
    seg_num = int(segment_spec["segmentNumber"])
    seg_label = str(segment_spec["label"])
    category = segment_spec.get("segmentedPropertyCategory")
    prop_type = segment_spec.get("segmentedPropertyType")
    expected_logical = str(segment_spec["logicalMaskSha256"])
    expected_obj = str(segment_spec.get("objectDigestSha256") or "")

    diagnostics: list[dict[str, Any]] = []

    try:
        mask = _decode_segment_full_mask(
            segment_spec["checkpointIndex"],
            segment_spec.get("checkpointPayloadPath"),
            allowed_root=allowed_root,
            allowed_input_root=allowed_input_root,
        )
        raw_slice_digests = list(segment_spec.get("sliceDigestsSha256") or [])
        if not force_recompute_digests and len(raw_slice_digests) == nz:
            slice_digests = [str(d) for d in raw_slice_digests]
            logical_sha = _logical_mask_sha256_from_slice_digests(nx, ny, nz, slice_digests)
            if logical_sha != expected_logical:
                slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask)
        else:
            slice_digests, logical_sha = compute_slice_digests_and_logical_sha256(mask)

        if logical_sha != expected_logical:
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Direct checkpoint logical digest mismatch for segment '{seg_id}'.",
                details={
                    "reason": "LOGICAL_DIGEST_MISMATCH",
                    "segmentId": seg_id,
                    "expectedLogicalMaskSha256": expected_logical,
                    "actualLogicalMaskSha256": logical_sha,
                },
            )

        obj_digest = compute_object_digest_sha256(
            regular_grid=canonical_grid,
            segment_id=seg_id,
            segment_number=seg_num,
            label=seg_label,
            category=category,
            prop_type=prop_type,
            slice_digests=slice_digests,
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return mask, slice_digests, logical_sha, obj_digest, diagnostics, round(elapsed_ms, 4)

    except AnnotationError as primary_exc:
        if primary_exc.code != "CORRUPT_ASSET":
            raise

        details = primary_exc.details or {}
        diag_base: dict[str, Any] = {
            "code": primary_exc.code,
            "reason": str(details.get("reason") or "CORRUPT_CHECKPOINT"),
            "message": primary_exc.message,
            "segmentId": seg_id,
            "recoveredFromOldChain": False,
            "fallbackAnchorRevision": None,
            "occurredAt": _utc_now_iso(),
        }
        if isinstance(details.get("chunkIndex"), int):
            diag_base["chunkIndex"] = int(details["chunkIndex"])
        if segment_spec.get("checkpointAssetId"):
            diag_base["corruptedAssetId"] = str(segment_spec["checkpointAssetId"])

        fallback_chains = list(segment_spec.get("fallbackChains") or [])
        if not fallback_chains:
            raise

        if emit_stderr is not None:
            emit_stderr(
                f"[spatial-worker] CORRUPT_ASSET detected on segment={seg_id} "
                f"reason={diag_base['reason']}; attempting recovery from intact old patch chain"
            )

        last_fallback_error: AnnotationError | None = None
        for chain in fallback_chains:
            anchor_spec = {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "segmentedPropertyCategory": category,
                "segmentedPropertyType": prop_type,
                "checkpointIndex": chain["anchorCheckpointIndex"],
                "checkpointPayloadPath": chain.get("anchorCheckpointPayloadPath"),
                "sliceDigestsSha256": chain.get("anchorSliceDigestsSha256") or [],
                "logicalMaskSha256": chain["anchorLogicalMaskSha256"],
                "objectDigestSha256": chain["anchorObjectDigestSha256"],
            }
            try:
                replayed = replay_segment_patch_chain(
                    regular_grid=canonical_grid,
                    anchor_segment=anchor_spec,
                    patches=list(chain.get("patches") or []),
                    allowed_root=allowed_root,
                    allowed_input_root=allowed_input_root,
                )
            except AnnotationError as fb_exc:
                last_fallback_error = fb_exc
                continue

            if replayed["logicalMaskSha256"] != expected_logical or not _object_digest_matches(
                replayed["objectDigestSha256"],
                replayed["logicalMaskSha256"],
                expected_obj,
            ):
                last_fallback_error = AnnotationError(
                    "CORRUPT_ASSET",
                    f"Fallback patch-chain replay for segment '{seg_id}' produced a digest mismatch.",
                    details={
                        "reason": "FALLBACK_DIGEST_MISMATCH",
                        "segmentId": seg_id,
                        "expectedLogicalMaskSha256": expected_logical,
                        "actualLogicalMaskSha256": replayed["logicalMaskSha256"],
                    },
                )
                continue

            diag_recovered = {
                **diag_base,
                "recoveredFromOldChain": True,
                "fallbackAnchorRevision": int(chain["anchorRevision"]),
            }
            diagnostics.append(diag_recovered)
            if emit_stderr is not None:
                emit_stderr(
                    f"[spatial-worker] recovered segment={seg_id} from intact anchor revision "
                    f"{chain['anchorRevision']} via {replayed['patchesReplayed']} XOR patch(es) "
                    f"in {replayed['replayDurationMs']} ms"
                )
            return (
                replayed["mask"],
                replayed["sliceDigestsSha256"],
                replayed["logicalMaskSha256"],
                replayed["objectDigestSha256"],
                diagnostics,
                float(replayed["replayDurationMs"]),
            )

        # No fallback chain succeeded -> re-raise with explicit diagnostic context
        raise AnnotationError(
            "CORRUPT_ASSET",
            f"Checkpoint for segment '{seg_id}' is corrupt and fallback chain recovery failed: {primary_exc.message}",
            details={
                **(primary_exc.details or {}),
                "segmentId": seg_id,
                "fallbackAttempted": True,
                "fallbackError": last_fallback_error.message if last_fallback_error else None,
            },
        ) from primary_exc


def _compute_all_pairwise_overlaps(
    *,
    masks_by_seg_id: dict[str, np.ndarray],
    segments_meta: list[dict[str, Any]],
    voxel_volume_mm3: float,
) -> list[dict[str, Any]]:
    ordered = sorted(segments_meta, key=lambda item: int(item["segmentNumber"]))
    overlaps: list[dict[str, Any]] = []
    for i, seg_a in enumerate(ordered):
        mask_a = masks_by_seg_id[str(seg_a["segmentId"])]
        cnt_a = int(seg_a["voxelCount"])
        for seg_b in ordered[i + 1 :]:
            mask_b = masks_by_seg_id[str(seg_b["segmentId"])]
            cnt_b = int(seg_b["voxelCount"])
            ov_count = int(np.count_nonzero((mask_a > 0) & (mask_b > 0)))
            ov_mm3 = ov_count * voxel_volume_mm3
            ov_ml = ov_mm3 / 1000.0
            overlaps.append(
                {
                    "segmentIds": [str(seg_a["segmentId"]), str(seg_b["segmentId"])],
                    "segmentNumbers": [int(seg_a["segmentNumber"]), int(seg_b["segmentNumber"])],
                    "segmentLabels": [str(seg_a["label"]), str(seg_b["label"])],
                    "overlapVoxelCount": ov_count,
                    "overlapVolumeMm3": _norm_zero(round(ov_mm3, 6)),
                    "overlapVolumeMl": _norm_zero(round(ov_ml, 6)),
                    "relation": _classify_overlap_relation(ov_count, cnt_a, cnt_b),
                }
            )
    return overlaps


def _encode_and_verify_checkpoint_to_dir(
    *,
    mask_zyx: np.ndarray,
    canonical_grid: dict[str, Any],
    segment_number: int,
    segment_label: str,
    logical_mask_sha256: str,
    output_dir: pathlib.Path,
    file_name: str,
    fault_mode: str = "none",
) -> tuple[dict[str, Any], str | None, str | None, int, float]:
    """Encode a D05 checkpoint, write atomically to output_dir, and verify round-trip integrity."""
    t_enc = time.perf_counter()
    try:
        ckpt_manifest, ckpt_bytes = encode_mask_checkpoint(
            mask_zyx,
            reference_grid=canonical_grid,
            segment_number=segment_number,
            segment_label=segment_label,
            codec=DEFAULT_MASK_CODEC,
            compression_level=DEFAULT_MASK_COMPRESSION_LEVEL,
            chunk_depth_z=DEFAULT_MASK_CHUNK_DEPTH_Z,
            precomputed_logical_mask_sha256=logical_mask_sha256,
        )
    except MaskCodecError as exc:
        raise AnnotationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    encode_ms = (time.perf_counter() - t_enc) * 1000.0

    if fault_mode == "interrupt":
        # Simulate mid-write interruption leaving only a partial staging temp file
        output_dir.mkdir(parents=True, exist_ok=True)
        partial_path = output_dir / f".{file_name}.interrupted.tmp"
        partial_bytes = ckpt_bytes[: max(1, len(ckpt_bytes) // 2)] if ckpt_bytes else b"\x00"
        partial_path.write_bytes(partial_bytes)
        raise AnnotationError(
            "WORKER_FAILED",
            f"Checkpoint compaction write interrupted mid-flight for segment #{segment_number}; old checkpoint and patch chain preserved.",
            details={
                "reason": "CHECKPOINT_WRITE_INTERRUPTED",
                "segmentNumber": segment_number,
                "intactOldChainPreserved": True,
            },
            retryable=True,
        )

    if ckpt_manifest["empty"]:
        return ckpt_manifest, None, None, 0, round(encode_ms, 4)

    output_dir.mkdir(parents=True, exist_ok=True)
    target_path = output_dir / file_name

    if fault_mode == "corrupt-chunk":
        # Flip a byte inside chunk 0 on disk while leaving manifest checksums unchanged
        mutated = bytearray(ckpt_bytes)
        flip_pos = min(len(mutated) - 1, max(0, int(ckpt_manifest["chunks"][0]["byteOffset"])))
        mutated[flip_pos] ^= 0xFF
        target_path.write_bytes(bytes(mutated))
        # Independent read-back verification MUST detect CORRUPT_ASSET and refuse promotion!
        try:
            MaskCheckpointReader(ckpt_manifest, target_path.read_bytes()).decode_full_mask()
        except MaskCodecError as exc:
            raise AnnotationError(
                exc.code,
                f"Compacted checkpoint failed integrity verification: {exc.message}",
                details={
                    **(exc.details or {}),
                    "segmentNumber": segment_number,
                    "intactOldChainPreserved": True,
                },
                retryable=False,
            ) from exc

    ckpt_sha = _atomic_write_bytes(target_path, ckpt_bytes)
    # Read-back verification of written checkpoint file
    try:
        MaskCheckpointReader(ckpt_manifest, target_path.read_bytes()).decode_full_mask()
    except MaskCodecError as exc:
        raise AnnotationError(
            exc.code,
            f"Compacted checkpoint failed read-back verification: {exc.message}",
            details={
                **(exc.details or {}),
                "segmentNumber": segment_number,
                "intactOldChainPreserved": True,
            },
            retryable=False,
        ) from exc

    return ckpt_manifest, file_name, ckpt_sha, len(ckpt_bytes), round(encode_ms, 4)


# --- Worker Operation 1: history.applyPatch (Undo / Redo with pre-value verification) ---


def run_history_apply_patch_operation(
    payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Apply inverse (undo) or forward (redo) XOR patches with strict pre-value & post-value checks."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        raise AnnotationError(
            getattr(exc, "code", "INVALID_ARGUMENT"),
            getattr(exc, "message", "Invalid history.applyPatch request payload."),
            details=getattr(exc, "details", None),
        ) from exc

    action = str(payload.get("action") or "")
    if action not in ("undo", "redo"):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Unsupported history.applyPatch action '{action}'; expected 'undo' or 'redo'.",
            details={"field": "action"},
        )

    regular_grid = payload.get("regularGrid")
    segments = payload.get("segments")
    patches = payload.get("patches")
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(regular_grid, dict):
        raise AnnotationError("INVALID_ARGUMENT", "regularGrid must be a JSON object.")
    if not isinstance(segments, list) or len(segments) == 0:
        raise AnnotationError("INVALID_ARGUMENT", "segments must be a non-empty array.")
    if not isinstance(patches, list) or len(patches) == 0:
        raise AnnotationError("INVALID_ARGUMENT", "patches must be a non-empty array.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise AnnotationError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")

    output_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_output_root is not None:
        output_extra.append(("allowedOutputRoot", allowed_output_root))
    resolved_output_dir = _resolve_authorized_path(
        output_dir,
        allowed_root=allowed_root,
        label="outputDir",
        extra_roots=output_extra or None,
    )

    canonical_grid, nx, ny, nz, voxel_volume_mm3 = _canonical_grid_and_voxel_vol(regular_grid)
    seg_by_id: dict[str, dict[str, Any]] = {str(s["segmentId"]): s for s in segments}
    patch_by_seg_id: dict[str, dict[str, Any]] = {str(p["segmentId"]): p for p in patches}

    t_start = time.perf_counter()
    diagnostics: list[dict[str, Any]] = []
    masks_after_by_id: dict[str, np.ndarray] = {}
    all_seg_meta: list[dict[str, Any]] = []
    updated_segments_out: list[dict[str, Any]] = []

    for seg in segments:
        seg_id = str(seg["segmentId"])
        seg_num = int(seg["segmentNumber"])
        seg_label = str(seg["label"])
        category = seg.get("segmentedPropertyCategory")
        prop_type = seg.get("segmentedPropertyType")

        before_mask, before_slice_digests, before_logical, before_obj, seg_diags, _ = (
            decode_or_recover_segment_mask(
                regular_grid=canonical_grid,
                segment_spec=seg,
                allowed_root=allowed_root,
                allowed_input_root=allowed_input_root,
                emit_stderr=emit_stderr,
            )
        )
        diagnostics.extend(seg_diags)

        patch_spec = patch_by_seg_id.get(seg_id)
        if patch_spec is None:
            # Untouched segment — keep 100% identical!
            masks_after_by_id[seg_id] = before_mask
            all_seg_meta.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": seg_label,
                    "voxelCount": int(np.count_nonzero(before_mask)),
                    "logicalMaskSha256": before_logical,
                    "objectDigestSha256": before_obj,
                }
            )
            continue

        # Strict PRE-VALUE verification BEFORE applying XOR patch!
        exp_before_logical = str(patch_spec["expectedBeforeDigestSha256"])
        exp_before_obj = str(patch_spec["expectedBeforeObjectDigestSha256"])
        if before_logical != exp_before_logical or not _object_digest_matches(
            before_obj, before_logical, exp_before_obj
        ):
            raise AnnotationError(
                "REVISION_CONFLICT",
                f"Pre-value verification failed for {action} on segment '{seg_id}': current mask digest does not match expected pre-value.",
                details={
                    "reason": "PRE_VALUE_DIGEST_MISMATCH",
                    "action": action,
                    "segmentId": seg_id,
                    "expectedBeforeDigestSha256": exp_before_logical,
                    "actualBeforeDigestSha256": before_logical,
                },
            )

        patch_bytes = _read_verified_patch_bytes(
            patch_spec["patchPayloadPath"],
            patch_spec.get("patchSha256"),
            allowed_root=allowed_root,
            allowed_input_root=allowed_input_root,
        )

        voxel_count_before = int(np.count_nonzero(before_mask))
        after_mask, stats = apply_xor_patch_to_mask(
            before_mask,
            patch_bytes,
            patch_spec["bboxIjk"],
        )

        changed_slices: list[int] = stats["changedSlices"]
        after_slice_digests = list(before_slice_digests)
        for z in changed_slices:
            after_slice_digests[z] = compute_canonical_slice_digest(after_mask[z])

        after_logical = _logical_mask_sha256_from_slice_digests(
            nx, ny, nz, after_slice_digests
        )
        after_obj = compute_object_digest_sha256(
            regular_grid=canonical_grid,
            segment_id=seg_id,
            segment_number=seg_num,
            label=seg_label,
            category=category,
            prop_type=prop_type,
            slice_digests=after_slice_digests,
        )

        # Strict POST-VALUE verification AFTER applying XOR patch!
        exp_after_logical = str(patch_spec["expectedAfterDigestSha256"])
        exp_after_obj = str(patch_spec["expectedAfterObjectDigestSha256"])
        if after_logical != exp_after_logical or not _object_digest_matches(
            after_obj, after_logical, exp_after_obj
        ):
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Post-value verification failed for {action} on segment '{seg_id}': reconstructed mask digest does not match expected target.",
                details={
                    "reason": "POST_VALUE_DIGEST_MISMATCH",
                    "action": action,
                    "segmentId": seg_id,
                    "expectedAfterDigestSha256": exp_after_logical,
                    "actualAfterDigestSha256": after_logical,
                },
            )

        voxel_count_after = int(np.count_nonzero(after_mask))
        vol_mm3_after = voxel_count_after * voxel_volume_mm3
        vol_ml_after = vol_mm3_after / 1000.0
        non_empty_slices_after = [
            int(z) for z in np.flatnonzero(np.any(after_mask, axis=(1, 2))).tolist()
        ]

        ckpt_manifest, ckpt_file_name, ckpt_sha, ckpt_len, _ = (
            _encode_and_verify_checkpoint_to_dir(
                mask_zyx=after_mask,
                canonical_grid=canonical_grid,
                segment_number=seg_num,
                segment_label=seg_label,
                logical_mask_sha256=after_logical,
                output_dir=resolved_output_dir,
                file_name=f"checkpoint_seg_{seg_num}.d05.bin",
            )
        )

        masks_after_by_id[seg_id] = after_mask
        all_seg_meta.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "voxelCount": voxel_count_after,
                "logicalMaskSha256": after_logical,
                "objectDigestSha256": after_obj,
            }
        )
        updated_segments_out.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "voxelCountBefore": voxel_count_before,
                "voxelCountAfter": voxel_count_after,
                "addedVoxels": stats["addedVoxels"],
                "removedVoxels": stats["removedVoxels"],
                "netDeltaVoxels": stats["netDeltaVoxels"],
                "volumeMm3After": _norm_zero(round(vol_mm3_after, 6)),
                "volumeMlAfter": _norm_zero(round(vol_ml_after, 6)),
                "patchBboxIjk": [int(v) for v in patch_spec["bboxIjk"]],
                "beforeDigestSha256": before_logical,
                "afterDigestSha256": after_logical,
                "beforeObjectDigestSha256": before_obj,
                "afterObjectDigestSha256": after_obj,
                "changedSlices": changed_slices,
                "recomputedSlices": list(changed_slices),
                "bboxIjk": ckpt_manifest["bboxXYZ"],
                "nonEmptySlices": non_empty_slices_after,
                "nonEmptySliceCount": len(non_empty_slices_after),
                "sliceDigestsSha256": after_slice_digests,
                "logicalMaskSha256": after_logical,
                "objectDigestSha256": after_obj,
                "checkpointIndex": ckpt_manifest,
                "stagedCheckpointFileName": ckpt_file_name,
                "checkpointFileSha256": ckpt_sha,
                "checkpointFileByteLength": ckpt_len,
            }
        )

    # Check if any requested patch segment was missing
    for seg_id in patch_by_seg_id:
        if seg_id not in seg_by_id:
            raise AnnotationError(
                "RESOURCE_NOT_FOUND",
                f"Patch target segment '{seg_id}' does not exist in segmentation.",
                details={"segmentId": seg_id},
            )

    overlaps = _compute_all_pairwise_overlaps(
        masks_by_seg_id=masks_after_by_id,
        segments_meta=all_seg_meta,
        voxel_volume_mm3=voxel_volume_mm3,
    )
    content_digest = compute_collection_content_digest_sha256(
        regular_grid=canonical_grid,
        segments=all_seg_meta,
    )
    seg_logical_digest = _compute_segmentation_logical_digest(
        canonical_grid, all_seg_meta
    )
    replay_ms = (time.perf_counter() - t_start) * 1000.0

    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] history.applyPatch action={action} segments={len(updated_segments_out)} "
            f"replayMs={replay_ms:.2f} recovered={len(diagnostics)}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "preValueVerified": True,
        "replayDurationMs": round(replay_ms, 4),
        "updatedSegments": updated_segments_out,
        "overlapSummary": overlaps,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": seg_logical_digest,
        "recoveryDiagnostics": diagnostics,
    }


# --- Worker Operation 2: history.diff (and restore patch emission when emitPatches=True) ---


def run_history_diff_operation(
    payload: Any,
    *,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Compute exact per-segment voxel & volume diffs between two pinned revisions.

    When emitPatches=True, also stages optimal XOR patches (rle-xor vs bitmap-xor) and
    verified D05 checkpoints in outputDir for history.restore.
    """
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        raise AnnotationError(
            getattr(exc, "code", "INVALID_ARGUMENT"),
            getattr(exc, "message", "Invalid history.diff request payload."),
            details=getattr(exc, "details", None),
        ) from exc

    regular_grid = payload.get("regularGrid")
    from_segments = payload.get("fromSegments")
    to_segments = payload.get("toSegments")
    filter_segment_ids = payload.get("segmentIds")
    emit_patches = bool(payload.get("emitPatches", False))
    verify_masks = bool(payload.get("verifyMasks", False))
    output_dir = payload.get("outputDir")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(regular_grid, dict):
        raise AnnotationError("INVALID_ARGUMENT", "regularGrid must be a JSON object.")
    if not isinstance(from_segments, list) or len(from_segments) == 0:
        raise AnnotationError("INVALID_ARGUMENT", "fromSegments must be a non-empty array.")
    if not isinstance(to_segments, list) or len(to_segments) == 0:
        raise AnnotationError("INVALID_ARGUMENT", "toSegments must be a non-empty array.")

    resolved_output_dir: pathlib.Path | None = None
    if emit_patches:
        if not isinstance(output_dir, str) or not output_dir.strip():
            raise AnnotationError(
                "INVALID_ARGUMENT",
                "outputDir is required when emitPatches=true.",
            )
        output_extra: list[tuple[str, str | pathlib.Path]] = []
        if allowed_output_root is not None:
            output_extra.append(("allowedOutputRoot", allowed_output_root))
        resolved_output_dir = _resolve_authorized_path(
            output_dir,
            allowed_root=allowed_root,
            label="outputDir",
            extra_roots=output_extra or None,
        )

    canonical_grid, nx, ny, nz, voxel_volume_mm3 = _canonical_grid_and_voxel_vol(regular_grid)

    from_by_id: dict[str, dict[str, Any]] = {str(s["segmentId"]): s for s in from_segments}
    to_by_id: dict[str, dict[str, Any]] = {str(s["segmentId"]): s for s in to_segments}

    ordered_seg_ids = [
        str(s["segmentId"])
        for s in sorted(to_segments, key=lambda item: int(item["segmentNumber"]))
    ]
    if filter_segment_ids is not None:
        filter_set = {str(sid) for sid in filter_segment_ids}
        ordered_seg_ids = [sid for sid in ordered_seg_ids if sid in filter_set]

    diagnostics: list[dict[str, Any]] = []
    segment_entries: list[dict[str, Any]] = []
    emitted_patches: list[dict[str, Any]] = []
    masks_to_by_id: dict[str, np.ndarray] = {}
    all_to_meta: list[dict[str, Any]] = []

    total_added = 0
    total_removed = 0
    changed_seg_count = 0

    for seg_id in ordered_seg_ids:
        from_seg = from_by_id.get(seg_id)
        to_seg = to_by_id.get(seg_id)
        if from_seg is None or to_seg is None:
            raise AnnotationError(
                "INVALID_ARGUMENT",
                f"Segment '{seg_id}' is missing from one of the compared revisions.",
                details={"segmentId": seg_id},
            )

        seg_num = int(to_seg["segmentNumber"])
        seg_label = str(to_seg["label"])
        category = to_seg.get("segmentedPropertyCategory")
        prop_type = to_seg.get("segmentedPropertyType")

        from_logical_decl = str(from_seg["logicalMaskSha256"])
        to_logical_decl = str(to_seg["logicalMaskSha256"])

        if from_logical_decl == to_logical_decl and not emit_patches and not verify_masks:
            v_before = int(from_seg["voxelCount"])
            v_after = int(to_seg["voxelCount"])
            vol_before = v_before * voxel_volume_mm3
            vol_after = v_after * voxel_volume_mm3
            segment_entries.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": seg_label,
                    "unchanged": True,
                    "addedVoxels": 0,
                    "removedVoxels": 0,
                    "netDeltaVoxels": 0,
                    "voxelCountBefore": v_before,
                    "voxelCountAfter": v_after,
                    "volumeBeforeMm3": _norm_zero(round(vol_before, 6)),
                    "volumeAfterMm3": _norm_zero(round(vol_after, 6)),
                    "volumeDeltaMm3": 0.0,
                    "volumeDeltaMl": 0.0,
                    "changedSlices": [],
                    "changedBboxIjk": None,
                    "beforeDigestSha256": from_logical_decl,
                    "afterDigestSha256": to_logical_decl,
                    "beforeObjectDigestSha256": str(from_seg["objectDigestSha256"]),
                    "afterObjectDigestSha256": str(to_seg["objectDigestSha256"]),
                    "perSliceDiffs": [],
                }
            )
            continue

        if from_logical_decl == to_logical_decl and verify_masks and not emit_patches:
            to_mask, _to_slices, to_logical, to_obj, to_diags, _ = (
                decode_or_recover_segment_mask(
                    regular_grid=canonical_grid,
                    segment_spec=to_seg,
                    allowed_root=allowed_root,
                    allowed_input_root=allowed_input_root,
                    emit_stderr=emit_stderr,
                    force_recompute_digests=True,
                )
            )
            diagnostics.extend(to_diags)
            v_recounted = int(np.count_nonzero(to_mask))
            vol_recounted = v_recounted * voxel_volume_mm3
            segment_entries.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": seg_label,
                    "unchanged": True,
                    "addedVoxels": 0,
                    "removedVoxels": 0,
                    "netDeltaVoxels": 0,
                    "voxelCountBefore": v_recounted,
                    "voxelCountAfter": v_recounted,
                    "volumeBeforeMm3": _norm_zero(round(vol_recounted, 6)),
                    "volumeAfterMm3": _norm_zero(round(vol_recounted, 6)),
                    "volumeDeltaMm3": 0.0,
                    "volumeDeltaMl": 0.0,
                    "changedSlices": [],
                    "changedBboxIjk": None,
                    "beforeDigestSha256": to_logical,
                    "afterDigestSha256": to_logical,
                    "beforeObjectDigestSha256": to_obj,
                    "afterObjectDigestSha256": to_obj,
                    "perSliceDiffs": [],
                }
            )
            continue

        from_mask, _from_slices, from_logical, from_obj, from_diags, _ = (
            decode_or_recover_segment_mask(
                regular_grid=canonical_grid,
                segment_spec=from_seg,
                allowed_root=allowed_root,
                allowed_input_root=allowed_input_root,
                emit_stderr=emit_stderr,
                force_recompute_digests=verify_masks,
            )
        )
        diagnostics.extend(from_diags)

        to_mask, to_slices, to_logical, to_obj, to_diags, _ = (
            decode_or_recover_segment_mask(
                regular_grid=canonical_grid,
                segment_spec=to_seg,
                allowed_root=allowed_root,
                allowed_input_root=allowed_input_root,
                emit_stderr=emit_stderr,
                force_recompute_digests=verify_masks,
            )
        )
        diagnostics.extend(to_diags)

        xor_mask = np.bitwise_xor(from_mask, to_mask)
        added_voxels = int(np.count_nonzero((from_mask == 0) & (to_mask == 1)))
        removed_voxels = int(np.count_nonzero((from_mask == 1) & (to_mask == 0)))
        net_delta = added_voxels - removed_voxels
        v_before = int(np.count_nonzero(from_mask))
        v_after = int(np.count_nonzero(to_mask))
        vol_before_mm3 = v_before * voxel_volume_mm3
        vol_after_mm3 = v_after * voxel_volume_mm3
        vol_delta_mm3 = net_delta * voxel_volume_mm3
        vol_delta_ml = vol_delta_mm3 / 1000.0
        changed_slices = [
            int(z) for z in np.flatnonzero(np.any(xor_mask, axis=(1, 2))).tolist()
        ]
        changed_bbox = _tight_bbox_ijk(xor_mask)
        seg_unchanged = added_voxels == 0 and removed_voxels == 0

        per_slice_diffs: list[dict[str, Any]] = []
        for z in changed_slices:
            fm_z = from_mask[z]
            tm_z = to_mask[z]
            xm_z = xor_mask[z]
            s_added = int(np.count_nonzero((fm_z == 0) & (tm_z == 1)))
            s_removed = int(np.count_nonzero((fm_z == 1) & (tm_z == 0)))
            s_before = int(np.count_nonzero(fm_z))
            s_after = int(np.count_nonzero(tm_z))
            y_occ = np.flatnonzero(xm_z.any(axis=1))
            x_occ = np.flatnonzero(xm_z.any(axis=0))
            s_bbox2d = (
                [int(x_occ[0]), int(x_occ[-1]) + 1, int(y_occ[0]), int(y_occ[-1]) + 1]
                if x_occ.size > 0 and y_occ.size > 0
                else None
            )
            per_slice_diffs.append(
                {
                    "zIndex": int(z),
                    "addedVoxels": s_added,
                    "removedVoxels": s_removed,
                    "netDeltaVoxels": s_added - s_removed,
                    "voxelCountBefore": s_before,
                    "voxelCountAfter": s_after,
                    "changedBbox2d": s_bbox2d,
                }
            )

        if not seg_unchanged:
            changed_seg_count += 1
            total_added += added_voxels
            total_removed += removed_voxels

        segment_entries.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "unchanged": seg_unchanged,
                "addedVoxels": added_voxels,
                "removedVoxels": removed_voxels,
                "netDeltaVoxels": net_delta,
                "voxelCountBefore": v_before,
                "voxelCountAfter": v_after,
                "volumeBeforeMm3": _norm_zero(round(vol_before_mm3, 6)),
                "volumeAfterMm3": _norm_zero(round(vol_after_mm3, 6)),
                "volumeDeltaMm3": _norm_zero(round(vol_delta_mm3, 6)),
                "volumeDeltaMl": _norm_zero(round(vol_delta_ml, 6)),
                "changedSlices": changed_slices,
                "changedBboxIjk": changed_bbox,
                "beforeDigestSha256": from_logical,
                "afterDigestSha256": to_logical,
                "beforeObjectDigestSha256": from_obj,
                "afterObjectDigestSha256": to_obj,
                "perSliceDiffs": per_slice_diffs,
            }
        )

        if emit_patches and resolved_output_dir is not None:
            masks_to_by_id[seg_id] = to_mask
            all_to_meta.append(
                {
                    "segmentId": seg_id,
                    "segmentNumber": seg_num,
                    "label": seg_label,
                    "voxelCount": v_after,
                    "logicalMaskSha256": to_logical,
                    "objectDigestSha256": to_obj,
                }
            )
            if not seg_unchanged and changed_bbox is not None:
                px0, px1, py0, py1, pz0, pz1 = changed_bbox
                xor_crop = np.ascontiguousarray(xor_mask[pz0:pz1, py0:py1, px0:px1])
                encoding, patch_bytes, rle_len, bitmap_len = encode_optimal_xor_patch(xor_crop)
                resolved_output_dir.mkdir(parents=True, exist_ok=True)
                patch_file_name = f"restore_patch_seg_{seg_num}.xor.bin"
                patch_sha = _atomic_write_bytes(
                    resolved_output_dir / patch_file_name,
                    patch_bytes,
                )

                ckpt_manifest, ckpt_file_name, ckpt_sha, ckpt_len, _ = (
                    _encode_and_verify_checkpoint_to_dir(
                        mask_zyx=to_mask,
                        canonical_grid=canonical_grid,
                        segment_number=seg_num,
                        segment_label=seg_label,
                        logical_mask_sha256=to_logical,
                        output_dir=resolved_output_dir,
                        file_name=f"restore_checkpoint_seg_{seg_num}.d05.bin",
                    )
                )
                non_empty_after = [
                    int(z) for z in np.flatnonzero(np.any(to_mask, axis=(1, 2))).tolist()
                ]
                emitted_patches.append(
                    {
                        "segmentId": seg_id,
                        "segmentNumber": seg_num,
                        "patchBboxIjk": changed_bbox,
                        "encoding": encoding,
                        "patchByteLength": len(patch_bytes),
                        "rleXorByteLength": rle_len,
                        "bitmapXorByteLength": bitmap_len,
                        "stagedPatchFileName": patch_file_name,
                        "patchFileSha256": patch_sha,
                        "updatedSegment": {
                            "segmentId": seg_id,
                            "segmentNumber": seg_num,
                            "voxelCountBefore": v_before,
                            "voxelCountAfter": v_after,
                            "addedVoxels": added_voxels,
                            "removedVoxels": removed_voxels,
                            "netDeltaVoxels": net_delta,
                            "volumeMm3After": _norm_zero(round(vol_after_mm3, 6)),
                            "volumeMlAfter": _norm_zero(round(vol_after_mm3 / 1000.0, 6)),
                            "patchBboxIjk": changed_bbox,
                            "beforeDigestSha256": from_logical,
                            "afterDigestSha256": to_logical,
                            "beforeObjectDigestSha256": from_obj,
                            "afterObjectDigestSha256": to_obj,
                            "changedSlices": changed_slices,
                            "recomputedSlices": list(changed_slices),
                            "bboxIjk": ckpt_manifest["bboxXYZ"],
                            "nonEmptySlices": non_empty_after,
                            "nonEmptySliceCount": len(non_empty_after),
                            "sliceDigestsSha256": to_slices,
                            "logicalMaskSha256": to_logical,
                            "objectDigestSha256": to_obj,
                            "checkpointIndex": ckpt_manifest,
                            "stagedCheckpointFileName": ckpt_file_name,
                            "checkpointFileSha256": ckpt_sha,
                            "checkpointFileByteLength": ckpt_len,
                        },
                    }
                )

    total_net = total_added - total_removed
    total_vol_delta_mm3 = total_net * voxel_volume_mm3
    total_vol_delta_ml = total_vol_delta_mm3 / 1000.0

    result: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "unchanged": changed_seg_count == 0,
        "totals": {
            "changedSegmentCount": changed_seg_count,
            "addedVoxels": total_added,
            "removedVoxels": total_removed,
            "netDeltaVoxels": total_net,
            "volumeDeltaMm3": _norm_zero(round(total_vol_delta_mm3, 6)),
            "volumeDeltaMl": _norm_zero(round(total_vol_delta_ml, 6)),
        },
        "segments": segment_entries,
        "emittedPatches": emitted_patches,
        "recoveryDiagnostics": diagnostics,
    }

    if emit_patches and all_to_meta:
        result["overlapSummary"] = _compute_all_pairwise_overlaps(
            masks_by_seg_id=masks_to_by_id,
            segments_meta=all_to_meta,
            voxel_volume_mm3=voxel_volume_mm3,
        )
        result["contentDigestSha256"] = compute_collection_content_digest_sha256(
            regular_grid=canonical_grid,
            segments=all_to_meta,
        )
        result["segmentationLogicalDigestSha256"] = _compute_segmentation_logical_digest(
            canonical_grid, all_to_meta
        )

    return result


# --- Worker Operation 3: history.compactCheckpoint ---


def run_history_compact_checkpoint_operation(
    payload: Any,
    *,
    emit_progress: Callable[[int, str, str], None] | None = None,
    emit_stderr: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Replay XOR patch chains from anchor -> targetRevision, verify all slice digests, and emit compacted D05 checkpoints."""
    try:
        check_schema_version(payload, SCHEMA_VERSION)
    except Exception as exc:
        raise AnnotationError(
            getattr(exc, "code", "INVALID_ARGUMENT"),
            getattr(exc, "message", "Invalid history.compactCheckpoint request payload."),
            details=getattr(exc, "details", None),
        ) from exc

    regular_grid = payload.get("regularGrid")
    anchor_revision = payload.get("anchorRevision")
    target_revision = payload.get("targetRevision")
    segment_tasks = payload.get("segments")
    output_dir = payload.get("outputDir")
    delay_ms = int(payload.get("delayMs") or 0)
    fault_mode = str(payload.get("faultMode") or "none")
    allowed_root = payload.get("allowedRoot")
    allowed_input_root = payload.get("allowedInputRoot")
    allowed_output_root = payload.get("allowedOutputRoot")

    if not isinstance(regular_grid, dict):
        raise AnnotationError("INVALID_ARGUMENT", "regularGrid must be a JSON object.")
    if not isinstance(segment_tasks, list) or len(segment_tasks) == 0:
        raise AnnotationError("INVALID_ARGUMENT", "segments must be a non-empty array.")
    if not isinstance(output_dir, str) or not output_dir.strip():
        raise AnnotationError("INVALID_ARGUMENT", "outputDir must be a non-empty string.")
    if fault_mode not in ("none", "interrupt", "corrupt-chunk"):
        raise AnnotationError(
            "INVALID_ARGUMENT",
            f"Unsupported checkpoint compaction faultMode '{fault_mode}'.",
        )

    output_extra: list[tuple[str, str | pathlib.Path]] = []
    if allowed_output_root is not None:
        output_extra.append(("allowedOutputRoot", allowed_output_root))
    resolved_output_dir = _resolve_authorized_path(
        output_dir,
        allowed_root=allowed_root,
        label="outputDir",
        extra_roots=output_extra or None,
    )

    canonical_grid, _nx, _ny, nz, _ = _canonical_grid_and_voxel_vol(regular_grid)

    if emit_progress is not None:
        emit_progress(
            0,
            "initializing",
            f"Starting checkpoint compaction from r{anchor_revision} to r{target_revision}.",
        )

    if delay_ms > 0:
        time.sleep(delay_ms / 1000.0)

    diagnostics: list[dict[str, Any]] = []
    compacted_segments: list[dict[str, Any]] = []
    all_seg_meta: list[dict[str, Any]] = []
    total_patches_replayed = 0
    total_patch_bytes_replayed = 0
    total_replay_ms = 0.0
    total_encode_ms = 0.0
    total_new_ckpt_bytes = 0

    for idx, task in enumerate(segment_tasks):
        anchor_seg = task["anchorSegment"]
        patches = list(task.get("patches") or [])
        expected = task["expectedTargetSegment"]
        fallback_chains = list(task.get("fallbackChains") or [])

        seg_id = str(expected["segmentId"])
        seg_num = int(expected["segmentNumber"])
        seg_label = str(expected["label"])

        if emit_progress is not None:
            pct = 10 + int((idx / max(1, len(segment_tasks))) * 60)
            emit_progress(pct, "replaying", f"Replaying {len(patches)} XOR patch(es) for {seg_id}.")

        recovered_from_old_chain = False
        try:
            replayed = replay_segment_patch_chain(
                regular_grid=canonical_grid,
                anchor_segment=anchor_seg,
                patches=patches,
                allowed_root=allowed_root,
                allowed_input_root=allowed_input_root,
            )
        except AnnotationError as primary_exc:
            if primary_exc.code != "CORRUPT_ASSET" or not fallback_chains:
                raise
            # Anchor itself was corrupted on disk -> fall back to an earlier intact anchor + full patch chain!
            details = primary_exc.details or {}
            diag_base: dict[str, Any] = {
                "code": primary_exc.code,
                "reason": str(details.get("reason") or "CORRUPT_ANCHOR_CHECKPOINT"),
                "message": primary_exc.message,
                "segmentId": seg_id,
                "recoveredFromOldChain": False,
                "fallbackAnchorRevision": None,
                "occurredAt": _utc_now_iso(),
            }
            if isinstance(details.get("chunkIndex"), int):
                diag_base["chunkIndex"] = int(details["chunkIndex"])
            if anchor_seg.get("checkpointAssetId"):
                diag_base["corruptedAssetId"] = str(anchor_seg["checkpointAssetId"])

            replayed = None
            for chain in fallback_chains:
                fb_anchor = {
                    **anchor_seg,
                    "checkpointIndex": chain["anchorCheckpointIndex"],
                    "checkpointPayloadPath": chain.get("anchorCheckpointPayloadPath"),
                    "sliceDigestsSha256": chain.get("anchorSliceDigestsSha256") or [],
                    "logicalMaskSha256": chain["anchorLogicalMaskSha256"],
                    "objectDigestSha256": chain["anchorObjectDigestSha256"],
                }
                try:
                    candidate = replay_segment_patch_chain(
                        regular_grid=canonical_grid,
                        anchor_segment=fb_anchor,
                        patches=list(chain.get("patches") or []),
                        allowed_root=allowed_root,
                        allowed_input_root=allowed_input_root,
                    )
                    replayed = candidate
                    recovered_from_old_chain = True
                    diagnostics.append(
                        {
                            **diag_base,
                            "recoveredFromOldChain": True,
                            "fallbackAnchorRevision": int(chain["anchorRevision"]),
                        }
                    )
                    break
                except AnnotationError:
                    continue

            if replayed is None:
                raise

        # Verify replayed mask matches expected target revision 100%!
        exp_logical = str(expected["logicalMaskSha256"])
        exp_obj = str(expected["objectDigestSha256"])
        exp_slices = list(expected.get("sliceDigestsSha256") or [])
        exp_voxel_count = int(expected["voxelCount"])
        exp_bbox = expected.get("bboxIjk")

        if replayed["logicalMaskSha256"] != exp_logical:
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Compacted replay logical digest mismatch for segment '{seg_id}' at revision {target_revision}.",
                details={
                    "reason": "COMPACTION_LOGICAL_DIGEST_MISMATCH",
                    "segmentId": seg_id,
                    "expectedLogicalMaskSha256": exp_logical,
                    "actualLogicalMaskSha256": replayed["logicalMaskSha256"],
                },
            )
        if not _object_digest_matches(
            replayed["objectDigestSha256"], replayed["logicalMaskSha256"], exp_obj
        ):
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Compacted replay object digest mismatch for segment '{seg_id}' at revision {target_revision}.",
                details={
                    "reason": "COMPACTION_OBJECT_DIGEST_MISMATCH",
                    "segmentId": seg_id,
                },
            )
        if len(exp_slices) == nz and replayed["sliceDigestsSha256"] != exp_slices:
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Compacted replay per-slice digests disagree with expected target revision {target_revision} for segment '{seg_id}'.",
                details={
                    "reason": "COMPACTION_SLICE_DIGEST_MISMATCH",
                    "segmentId": seg_id,
                },
            )
        if replayed["voxelCount"] != exp_voxel_count or replayed["bboxIjk"] != exp_bbox:
            raise AnnotationError(
                "CORRUPT_ASSET",
                f"Compacted replay voxel count or bbox disagrees with target revision {target_revision} for segment '{seg_id}'.",
                details={
                    "reason": "COMPACTION_GEOMETRY_MISMATCH",
                    "segmentId": seg_id,
                },
            )

        # Apply faultMode only on the first non-empty (or first) segment
        seg_fault_mode = fault_mode if (idx == 0 or (fault_mode == "corrupt-chunk" and replayed["voxelCount"] > 0)) else "none"
        if fault_mode == "corrupt-chunk" and replayed["voxelCount"] == 0 and idx < len(segment_tasks) - 1:
            seg_fault_mode = "none"

        ckpt_manifest, ckpt_file_name, ckpt_sha, ckpt_len, encode_ms = (
            _encode_and_verify_checkpoint_to_dir(
                mask_zyx=replayed["mask"],
                canonical_grid=canonical_grid,
                segment_number=seg_num,
                segment_label=seg_label,
                logical_mask_sha256=replayed["logicalMaskSha256"],
                output_dir=resolved_output_dir,
                file_name=f"compacted_seg_{seg_num}.d05.bin",
                fault_mode=seg_fault_mode,
            )
        )

        total_patches_replayed += int(replayed["patchesReplayed"])
        total_patch_bytes_replayed += int(replayed["patchBytesReplayed"])
        total_replay_ms += float(replayed["replayDurationMs"])
        total_encode_ms += encode_ms
        total_new_ckpt_bytes += ckpt_len

        all_seg_meta.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "voxelCount": replayed["voxelCount"],
                "logicalMaskSha256": replayed["logicalMaskSha256"],
                "objectDigestSha256": replayed["objectDigestSha256"],
            }
        )
        compacted_segments.append(
            {
                "segmentId": seg_id,
                "segmentNumber": seg_num,
                "label": seg_label,
                "patchesReplayed": int(replayed["patchesReplayed"]),
                "patchBytesReplayed": int(replayed["patchBytesReplayed"]),
                "replayDurationMs": float(replayed["replayDurationMs"]),
                "encodeDurationMs": encode_ms,
                "voxelCount": int(replayed["voxelCount"]),
                "bboxIjk": replayed["bboxIjk"],
                "sliceDigestsSha256": replayed["sliceDigestsSha256"],
                "logicalMaskSha256": replayed["logicalMaskSha256"],
                "objectDigestSha256": replayed["objectDigestSha256"],
                "sliceDigestsVerified": True,
                "recoveredFromOldChain": recovered_from_old_chain,
                "checkpointIndex": ckpt_manifest,
                "stagedCheckpointFileName": ckpt_file_name,
                "checkpointFileSha256": ckpt_sha,
                "checkpointFileByteLength": ckpt_len,
            }
        )

    content_digest = compute_collection_content_digest_sha256(
        regular_grid=canonical_grid,
        segments=all_seg_meta,
    )
    seg_logical_digest = _compute_segmentation_logical_digest(
        canonical_grid, all_seg_meta
    )

    if emit_progress is not None:
        emit_progress(
            100,
            "verified",
            f"Compacted checkpoint verified for r{target_revision} ({total_patches_replayed} patch(es), {total_replay_ms:.2f} ms replay).",
        )
    if emit_stderr is not None:
        emit_stderr(
            f"[spatial-worker] history.compactCheckpoint anchor=r{anchor_revision} target=r{target_revision} "
            f"patches={total_patches_replayed} replayMs={total_replay_ms:.2f} encodeMs={total_encode_ms:.2f} "
            f"newBytes={total_new_ckpt_bytes}"
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "totalPatchesReplayed": total_patches_replayed,
        "totalPatchBytesReplayed": total_patch_bytes_replayed,
        "replayDurationMs": round(total_replay_ms, 4),
        "encodeDurationMs": round(total_encode_ms, 4),
        "newCheckpointBytes": total_new_ckpt_bytes,
        "contentDigestSha256": content_digest,
        "segmentationLogicalDigestSha256": seg_logical_digest,
        "segments": compacted_segments,
        "recoveryDiagnostics": diagnostics,
    }
