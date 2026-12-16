#!/usr/bin/env python3
"""
MS-69 Isolated Spatial Evaluation Process (`scripts/eval-metrics-isolated.py`).

Runs strictly outside the annotation Agent's workspace and process boundary via
the locked Spatial Engine Python environment (`numpy` + `SimpleITK`, 0 new deps):

    uv --directory engine/spatial run --locked --no-config --offline \
      python scripts/eval-metrics-isolated.py --input <spec.json>

Computes exact anisotropic physical-space 3D evaluation metrics:
  - 3D Dice (baseline, candidate, delta)
  - 95th-percentile symmetric Hausdorff Distance HD95 in mm (physical spacing)
  - 26-connected Lesion Recall & False Positive Count
  - 3D Topology-Preserving Skeletonized Centerline Dice (clDice, Shit et al. 2021)
    for vascular/tubular targets; explicitly `null` + `non_tubular_target` otherwise
  - Local ROI Error Repair Rate, Net ROI Error Reduction, & Out-of-ROI Modified Voxels
  - Strict Ground-Truth Isolation Guard (fails closed with exit code 2 if reference
    path lies inside any agent-accessible workspace or import root)
  - Honest Unreferenced Task handling (`hasGroundTruth: false` -> GT metrics `null`
    with explicit `no_ground_truth_unreferenced_task` reasons)
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import deque
from typing import Any

import numpy as np
import SimpleITK as sitk


# ---------------------------------------------------------------------------
# Ground-truth path isolation guard
# ---------------------------------------------------------------------------

def _normalize_lexical_path(path_str: str) -> str:
    return os.path.normcase(os.path.abspath(path_str))


def _normalize_real_path(path_str: str) -> str:
    real = os.path.realpath(os.path.abspath(path_str))
    return os.path.normcase(real)


def _is_subpath_pair(child_norm: str, parent_norm: str) -> bool:
    try:
        common = os.path.commonpath([child_norm, parent_norm])
    except ValueError:
        return False
    return common == parent_norm


def verify_ground_truth_isolation(
    reference_path: str,
    candidate_path: str | None,
    baseline_path: str | None,
    agent_workspace_roots: list[str],
) -> dict[str, Any]:
    ref_lex = _normalize_lexical_path(reference_path)
    ref_real = _normalize_real_path(reference_path)
    for root in agent_workspace_roots:
        if not root:
            continue
        root_lex = _normalize_lexical_path(root)
        root_real = _normalize_real_path(root)
        # Enforce containment on BOTH lexical (abspath) AND resolved (realpath) paths
        # to catch both forward symlinks and reverse directory junctions.
        if (
            _is_subpath_pair(ref_lex, root_lex)
            or _is_subpath_pair(ref_real, root_real)
            or _is_subpath_pair(ref_lex, root_real)
            or _is_subpath_pair(ref_real, root_lex)
        ):
            raise PermissionError(
                "GROUND_TRUTH_ISOLATION_VIOLATION: reference mask lies inside an agent-accessible directory."
            )
    if candidate_path and (
        _normalize_real_path(candidate_path) == ref_real
        or _normalize_lexical_path(candidate_path) == ref_lex
    ):
        raise PermissionError(
            "GROUND_TRUTH_ISOLATION_VIOLATION: candidateMaskPath equals referenceMaskPath."
        )
    if baseline_path and (
        _normalize_real_path(baseline_path) == ref_real
        or _normalize_lexical_path(baseline_path) == ref_lex
    ):
        raise PermissionError(
            "GROUND_TRUTH_ISOLATION_VIOLATION: baselineMaskPath equals referenceMaskPath."
        )
    return {
        "isolated": True,
        "checkedAgentRootCount": len([r for r in agent_workspace_roots if r]),
        "checkedModes": ["lexical_abspath", "resolved_realpath"],
        "processBoundary": "separate_evaluator_subprocess",
    }


# ---------------------------------------------------------------------------
# Grid alignment & NIfTI loading
# ---------------------------------------------------------------------------

def _load_binary_mask(path_str: str, label_value: int | None = None) -> tuple[sitk.Image, np.ndarray]:
    img = sitk.ReadImage(path_str)
    arr = sitk.GetArrayFromImage(img)
    if label_value is not None:
        bin_arr = (arr == label_value).astype(np.uint8)
    else:
        bin_arr = (arr > 0).astype(np.uint8)
    bin_img = sitk.GetImageFromArray(bin_arr)
    bin_img.CopyInformation(img)
    return bin_img, bin_arr


def _assert_same_grid(img_a: sitk.Image, img_b: sitk.Image, name_a: str, name_b: str) -> None:
    if img_a.GetSize() != img_b.GetSize():
        raise ValueError(f"GRID_MISMATCH: size {name_a}={img_a.GetSize()} vs {name_b}={img_b.GetSize()}")
    if not np.allclose(img_a.GetSpacing(), img_b.GetSpacing(), atol=1e-5, rtol=1e-5):
        raise ValueError(f"GRID_MISMATCH: spacing {name_a}={img_a.GetSpacing()} vs {name_b}={img_b.GetSpacing()}")
    if not np.allclose(img_a.GetOrigin(), img_b.GetOrigin(), atol=1e-4, rtol=1e-4):
        raise ValueError(f"GRID_MISMATCH: origin {name_a}={img_a.GetOrigin()} vs {name_b}={img_b.GetOrigin()}")
    if not np.allclose(img_a.GetDirection(), img_b.GetDirection(), atol=1e-5, rtol=1e-5):
        raise ValueError(f"GRID_MISMATCH: direction {name_a} vs {name_b}")


# ---------------------------------------------------------------------------
# Core 3D spatial metrics
# ---------------------------------------------------------------------------

def compute_dice_3d(mask_a: np.ndarray, mask_b: np.ndarray) -> float:
    a = mask_a > 0
    b = mask_b > 0
    sum_ab = int(a.sum()) + int(b.sum())
    if sum_ab == 0:
        return 1.0
    inter = int(np.logical_and(a, b).sum())
    return round((2.0 * inter) / float(sum_ab), 6)


def compute_hd95_mm(mask_img: sitk.Image, ref_img: sitk.Image) -> tuple[float | None, str | None]:
    mask_arr = sitk.GetArrayViewFromImage(mask_img) > 0
    ref_arr = sitk.GetArrayViewFromImage(ref_img) > 0
    m_count = int(mask_arr.sum())
    r_count = int(ref_arr.sum())
    if m_count == 0 and r_count == 0:
        return 0.0, None
    if m_count == 0:
        return None, "empty_candidate_mask_undefined_hd95"
    if r_count == 0:
        return None, "empty_reference_mask_undefined_hd95"

    # Pad BOTH masks by 1 zero voxel on all 6 faces BEFORE BinaryContour so
    # border-touching and full-volume masks retain true exterior boundary faces!
    pad_lower = [1, 1, 1]
    pad_upper = [1, 1, 1]
    mask_pad = sitk.ConstantPad(mask_img, pad_lower, pad_upper, 0)
    ref_pad = sitk.ConstantPad(ref_img, pad_lower, pad_upper, 0)

    # Extract 3D surface boundary voxels (6-connected interior boundary)
    mask_surf_img = sitk.BinaryContour(mask_pad, fullyConnected=False, backgroundValue=0, foregroundValue=1)
    ref_surf_img = sitk.BinaryContour(ref_pad, fullyConnected=False, backgroundValue=0, foregroundValue=1)

    mask_surf = sitk.GetArrayViewFromImage(mask_surf_img) > 0
    ref_surf = sitk.GetArrayViewFromImage(ref_surf_img) > 0
    if not np.any(mask_surf) or not np.any(ref_surf):
        return None, "degenerate_empty_surface_undefined_hd95"

    # Signed Maurer distance in physical mm (useImageSpacing=True)
    dist_to_ref = sitk.Abs(
        sitk.SignedMaurerDistanceMap(
            ref_surf_img,
            insideIsPositive=False,
            squaredDistance=False,
            useImageSpacing=True,
        )
    )
    dist_to_mask = sitk.Abs(
        sitk.SignedMaurerDistanceMap(
            mask_surf_img,
            insideIsPositive=False,
            squaredDistance=False,
            useImageSpacing=True,
        )
    )

    d_m2r = sitk.GetArrayViewFromImage(dist_to_ref)[mask_surf]
    d_r2m = sitk.GetArrayViewFromImage(dist_to_mask)[ref_surf]
    symmetric = np.concatenate([d_m2r, d_r2m])
    if symmetric.size == 0:
        return None, "degenerate_empty_surface_undefined_hd95"
    return round(float(np.percentile(symmetric, 95)), 6), None


def compute_lesion_detection_26conn(
    pred_img: sitk.Image,
    ref_img: sitk.Image,
) -> dict[str, Any]:
    ref_cc = sitk.GetArrayFromImage(sitk.ConnectedComponent(ref_img, True))
    pred_cc = sitk.GetArrayFromImage(sitk.ConnectedComponent(pred_img, True))

    ref_ids = [int(v) for v in np.unique(ref_cc) if v > 0]
    pred_ids = [int(v) for v in np.unique(pred_cc) if v > 0]

    pred_bin = pred_cc > 0
    ref_bin = ref_cc > 0

    recalled = 0
    for rid in ref_ids:
        if np.any(pred_bin[ref_cc == rid]):
            recalled += 1

    false_positives = 0
    for pid in pred_ids:
        if not np.any(ref_bin[pred_cc == pid]):
            false_positives += 1

    recall = round(recalled / float(len(ref_ids)), 6) if ref_ids else None
    return {
        "referenceComponentCount": len(ref_ids),
        "predictedComponentCount": len(pred_ids),
        "detectedReferenceComponents": recalled,
        "lesionRecall": recall,
        "falsePositiveCount": false_positives,
    }


# ---------------------------------------------------------------------------
# 3D Topology-Preserving Skeletonization & clDice (Shit et al., CVPR 2021)
# ---------------------------------------------------------------------------

_OFFSETS_26 = [
    (dz, dy, dx)
    for dz in (-1, 0, 1)
    for dy in (-1, 0, 1)
    for dx in (-1, 0, 1)
    if not (dz == 0 and dy == 0 and dx == 0)
]

_OFFSETS_6 = [
    (-1, 0, 0),
    (1, 0, 0),
    (0, -1, 0),
    (0, 1, 0),
    (0, 0, -1),
    (0, 0, 1),
]

# Precompute 26-neighbor adjacency inside 3x3x3 cube excluding center (1,1,1)
_N26_INDEX = {pos: idx for idx, pos in enumerate(_OFFSETS_26)}
_N26_ADJ: list[list[int]] = []
for z0, y0, x0 in _OFFSETS_26:
    adj = []
    for z1, y1, x1 in _OFFSETS_26:
        if (z0, y0, x0) == (z1, y1, x1):
            continue
        if max(abs(z0 - z1), abs(y0 - y1), abs(x0 - x1)) <= 1:
            adj.append(_N26_INDEX[(z1, y1, x1)])
    _N26_ADJ.append(adj)

# Precompute 6-connected background adjacency among the 18-neighborhood (excluding center)
_OFFSETS_18 = [p for p in _OFFSETS_26 if abs(p[0]) + abs(p[1]) + abs(p[2]) <= 2]
_N18_INDEX = {pos: idx for idx, pos in enumerate(_OFFSETS_18)}
_N6_INDICES_IN_18 = [_N18_INDEX[p] for p in _OFFSETS_6]
_N18_ADJ6: list[list[int]] = []
for z0, y0, x0 in _OFFSETS_18:
    adj = []
    for z1, y1, x1 in _OFFSETS_18:
        if abs(z0 - z1) + abs(y0 - y1) + abs(x0 - x1) == 1:
            adj.append(_N18_INDEX[(z1, y1, x1)])
    _N18_ADJ6.append(adj)


def _is_simple_point_3d(nb: np.ndarray) -> bool:
    """
    Exact Bertrand (1994) topological simple-point predicate in 3D (26-fg / 6-bg):
      - T26(p, X) == 1: foreground in N26*(p) has exactly 1 26-connected component
      - T6(p, ~X) == 1: background in N18*(p) adjacent to N6*(p) has exactly 1 6-connected component
    Also preserves endpoints (<= 1 foreground neighbor in N26*).
    """
    fg_nodes = [
        idx
        for idx, (dz, dy, dx) in enumerate(_OFFSETS_26)
        if nb[1 + dz, 1 + dy, 1 + dx]
    ]
    if len(fg_nodes) <= 1:
        # Preserve endpoints and isolated points
        return False

    # Check T26(p, X) == 1
    fg_set = set(fg_nodes)
    visited = {fg_nodes[0]}
    q = deque([fg_nodes[0]])
    while q:
        cur = q.popleft()
        for nxt in _N26_ADJ[cur]:
            if nxt in fg_set and nxt not in visited:
                visited.add(nxt)
                q.append(nxt)
    if len(visited) != len(fg_set):
        return False

    # Check T6(p, ~X) == 1 on background nodes in N18* reachable from N6*
    bg18 = {
        idx
        for idx, (dz, dy, dx) in enumerate(_OFFSETS_18)
        if not nb[1 + dz, 1 + dy, 1 + dx]
    }
    bg6_seeds = [idx for idx in _N6_INDICES_IN_18 if idx in bg18]
    if not bg6_seeds:
        return False
    bg_visited = {bg6_seeds[0]}
    bq = deque([bg6_seeds[0]])
    while bq:
        cur = bq.popleft()
        for nxt in _N18_ADJ6[cur]:
            if nxt in bg18 and nxt not in bg_visited:
                bg_visited.add(nxt)
                bq.append(nxt)
    for seed in bg6_seeds:
        if seed not in bg_visited:
            return False
    return True


def skeletonize_3d(binary_mask: np.ndarray, max_iterations: int = 64) -> np.ndarray:
    """
    6-directional 3D topology-preserving iterative thinning (Bertrand simple-point
    criterion, 26-foreground / 6-background). Operates on tight padded bbox.
    """
    mask = binary_mask > 0
    if not np.any(mask):
        return np.zeros_like(binary_mask, dtype=np.uint8)

    coords = np.argwhere(mask)
    z0, y0, x0 = coords.min(axis=0)
    z1, y1, x1 = coords.max(axis=0) + 1

    # Pad by 1 voxel of zeros on all 6 faces
    sub = np.pad(mask[z0:z1, y0:y1, x0:x1].copy(), 1, mode="constant", constant_values=False)

    # 6 directional sub-iterations (North/South/West/East/Up/Down)
    directions = [
        (-1, 0, 0),
        (1, 0, 0),
        (0, -1, 0),
        (0, 1, 0),
        (0, 0, -1),
        (0, 0, 1),
    ]

    for _ in range(max_iterations):
        changed = False
        for dz, dy, dx in directions:
            # Find border voxels facing background in direction (dz, dy, dx)
            inner = sub[1:-1, 1:-1, 1:-1]
            neighbor = sub[
                1 + dz : sub.shape[0] - 1 + dz,
                1 + dy : sub.shape[1] - 1 + dy,
                1 + dx : sub.shape[2] - 1 + dx,
            ]
            candidates = np.argwhere(inner & (~neighbor))
            if len(candidates) == 0:
                continue
            # Sequential simple-point re-check preserves strict 3D topology
            for cz, cy, cx in candidates:
                pz, py, px = int(cz) + 1, int(cy) + 1, int(cx) + 1
                if not sub[pz, py, px]:
                    continue
                nb = sub[pz - 1 : pz + 2, py - 1 : py + 2, px - 1 : px + 2]
                if _is_simple_point_3d(nb):
                    sub[pz, py, px] = False
                    changed = True
        if not changed:
            break

    out = np.zeros(binary_mask.shape, dtype=np.uint8)
    out[z0:z1, y0:y1, x0:x1] = sub[1:-1, 1:-1, 1:-1].astype(np.uint8)
    return out


def compute_cldice_3d(pred_arr: np.ndarray, ref_arr: np.ndarray) -> dict[str, Any]:
    pred_bin = pred_arr > 0
    ref_bin = ref_arr > 0
    s_pred = skeletonize_3d(pred_bin) > 0
    s_ref = skeletonize_3d(ref_bin) > 0

    s_pred_count = int(s_pred.sum())
    s_ref_count = int(s_ref.sum())

    if s_pred_count == 0 and s_ref_count == 0:
        return {
            "clDice": 1.0,
            "tprec": 1.0,
            "tsens": 1.0,
            "skeletonPredVoxels": 0,
            "skeletonRefVoxels": 0,
        }

    tprec = float(np.logical_and(s_pred, ref_bin).sum()) / float(s_pred_count) if s_pred_count > 0 else 0.0
    tsens = float(np.logical_and(s_ref, pred_bin).sum()) / float(s_ref_count) if s_ref_count > 0 else 0.0
    cl_dice = (2.0 * tprec * tsens) / (tprec + tsens) if (tprec + tsens) > 0 else 0.0

    return {
        "clDice": round(cl_dice, 6),
        "tprec": round(tprec, 6),
        "tsens": round(tsens, 6),
        "skeletonPredVoxels": s_pred_count,
        "skeletonRefVoxels": s_ref_count,
    }


# ---------------------------------------------------------------------------
# ROI repair & out-of-ROI drift accounting
# ---------------------------------------------------------------------------

def _build_roi_mask(
    shape_zyx: tuple[int, int, int],
    roi_mask_path: str | None,
    roi_ijk: list[int] | None,
    ref_img: sitk.Image | None,
) -> np.ndarray:
    if roi_mask_path:
        roi_img, roi_arr = _load_binary_mask(roi_mask_path)
        if ref_img is not None:
            _assert_same_grid(roi_img, ref_img, "authorizedRoi", "reference")
        return roi_arr > 0
    if roi_ijk and len(roi_ijk) == 6:
        x0, x1, y0, y1, z0, z1 = [int(v) for v in roi_ijk]
        roi = np.zeros(shape_zyx, dtype=bool)
        nz, ny, nx = shape_zyx
        roi[
            max(0, z0) : min(nz, z1),
            max(0, y0) : min(ny, y1),
            max(0, x0) : min(nx, x1),
        ] = True
        return roi
    return np.ones(shape_zyx, dtype=bool)


def evaluate_request(req: dict[str, Any]) -> dict[str, Any]:
    case_id = str(req["caseId"])
    tier = str(req.get("tier", "phantom"))
    target_kind = str(req.get("targetKind", "solid_lesion"))
    has_gt = bool(req.get("hasGroundTruth", True))
    label_value = req.get("labelValue")
    if label_value is not None:
        label_value = int(label_value)

    paths = req.get("evaluatorOnlyPaths") or {}
    ref_path = paths.get("referenceMaskPath")
    base_path = paths.get("baselineMaskPath")
    cand_path = paths.get("candidateMaskPath")
    roi_path = paths.get("authorizedRoiMaskPath")
    roi_ijk = req.get("authorizedRoiIjk")
    agent_roots = [str(r) for r in (req.get("agentWorkspaceRoots") or [])]

    not_applicable: dict[str, str] = {}

    if not has_gt:
        # Real unreferenced clinical task: strictly mark all GT-dependent metrics N/A
        reason = "no_ground_truth_unreferenced_task"
        for k in (
            "dice3d",
            "hd95Mm",
            "lesionRecall",
            "falsePositiveCount",
            "clDice",
            "localRepairRate",
            "netRoiErrorReductionRate",
        ):
            not_applicable[k] = reason

        in_roi_mod = 0
        out_roi_mod = 0
        base_vox = None
        cand_vox = None
        if base_path and cand_path:
            base_img, base_arr = _load_binary_mask(base_path, label_value)
            cand_img, cand_arr = _load_binary_mask(cand_path, label_value)
            _assert_same_grid(base_img, cand_img, "baseline", "candidate")
            roi_mask = _build_roi_mask(base_arr.shape, roi_path, roi_ijk, base_img)
            changed = (cand_arr > 0) != (base_arr > 0)
            in_roi_mod = int(np.sum(changed & roi_mask))
            out_roi_mod = int(np.sum(changed & (~roi_mask)))
            base_vox = int((base_arr > 0).sum())
            cand_vox = int((cand_arr > 0).sum())

        return {
            "ok": True,
            "caseId": case_id,
            "tier": tier,
            "targetKind": target_kind,
            "hasGroundTruth": False,
            "gtIsolation": {
                "isolated": True,
                "checkedAgentRootCount": len(agent_roots),
                "processBoundary": "separate_evaluator_subprocess",
                "note": "No ground-truth reference mask exists for unreferenced task.",
            },
            "voxelCounts": {
                "reference": None,
                "baseline": base_vox,
                "candidate": cand_vox,
            },
            "dice3d": None,
            "hd95Mm": None,
            "lesionRecall": None,
            "falsePositiveCount": None,
            "clDice": None,
            "localRepairRate": None,
            "netRoiErrorReductionRate": None,
            "roiAudit": {
                "inRoiModifiedVoxels": in_roi_mod,
                "outOfRoiModifiedVoxels": out_roi_mod,
                "baselineErrorVoxelsInRoi": None,
                "repairedVoxelsInRoi": None,
                "remainingErrorVoxelsInRoi": None,
                "newlyIntroducedErrorVoxelsInRoi": None,
                "outOfRoiErrorIntroducedVoxels": None,
            },
            "notApplicableReasons": not_applicable,
        }

    # Reference-evaluated path (Phantom or Controlled Perturbation)
    if not ref_path or not base_path or not cand_path:
        raise ValueError("referenceMaskPath, baselineMaskPath, and candidateMaskPath are required when hasGroundTruth=true.")

    gt_isolation = verify_ground_truth_isolation(
        reference_path=ref_path,
        candidate_path=cand_path,
        baseline_path=base_path,
        agent_workspace_roots=agent_roots,
    )

    ref_img, ref_arr = _load_binary_mask(ref_path, label_value)
    base_img, base_arr = _load_binary_mask(base_path, label_value)
    cand_img, cand_arr = _load_binary_mask(cand_path, label_value)

    _assert_same_grid(base_img, ref_img, "baseline", "reference")
    _assert_same_grid(cand_img, ref_img, "candidate", "reference")

    roi_mask = _build_roi_mask(ref_arr.shape, roi_path, roi_ijk, ref_img)

    # 1. 3D Dice
    dice_base = compute_dice_3d(base_arr, ref_arr)
    dice_cand = compute_dice_3d(cand_arr, ref_arr)
    dice_delta = round(dice_cand - dice_base, 6)

    # 2. Physical anisotropic HD95 (mm)
    hd95_base, hd95_base_na = compute_hd95_mm(base_img, ref_img)
    hd95_cand, hd95_cand_na = compute_hd95_mm(cand_img, ref_img)
    hd95_delta = (
        round(hd95_cand - hd95_base, 6)
        if (hd95_base is not None and hd95_cand is not None)
        else None
    )
    if hd95_cand_na:
        not_applicable["hd95Mm"] = hd95_cand_na
    elif hd95_base_na:
        not_applicable["hd95MmBaseline"] = hd95_base_na

    # 3. 26-connected Lesion Recall & False Positive Count
    det_base = compute_lesion_detection_26conn(base_img, ref_img)
    det_cand = compute_lesion_detection_26conn(cand_img, ref_img)
    recall_delta = (
        round(det_cand["lesionRecall"] - det_base["lesionRecall"], 6)
        if (det_cand["lesionRecall"] is not None and det_base["lesionRecall"] is not None)
        else None
    )

    # 4. Vascular 3D clDice (ONLY for tubular targets)
    if target_kind == "vascular_tubular":
        cl_base = compute_cldice_3d(base_arr, ref_arr)
        cl_cand = compute_cldice_3d(cand_arr, ref_arr)
        cl_dice_block: dict[str, Any] | None = {
            "baseline": cl_base["clDice"],
            "candidate": cl_cand["clDice"],
            "delta": round(cl_cand["clDice"] - cl_base["clDice"], 6),
            "candidateTprec": cl_cand["tprec"],
            "candidateTsens": cl_cand["tsens"],
            "baselineTprec": cl_base["tprec"],
            "baselineTsens": cl_base["tsens"],
            "skeletonRefVoxels": cl_cand["skeletonRefVoxels"],
            "skeletonBaselineVoxels": cl_base["skeletonPredVoxels"],
            "skeletonCandidateVoxels": cl_cand["skeletonPredVoxels"],
        }
    else:
        cl_dice_block = None
        not_applicable["clDice"] = "non_tubular_target"

    # 5. Local ROI Repair Rate & Out-of-ROI Modified Voxels
    ref_b = ref_arr > 0
    base_b = base_arr > 0
    cand_b = cand_arr > 0

    changed = cand_b != base_b
    in_roi_mod = int(np.sum(changed & roi_mask))
    out_roi_mod = int(np.sum(changed & (~roi_mask)))

    base_err_roi = (base_b != ref_b) & roi_mask
    repaired_roi = base_err_roi & (cand_b == ref_b)
    rem_err_roi = (cand_b != ref_b) & roi_mask
    new_err_roi = (base_b == ref_b) & (cand_b != ref_b) & roi_mask
    out_roi_err = (base_b == ref_b) & (cand_b != ref_b) & (~roi_mask)

    base_err_cnt = int(base_err_roi.sum())
    repaired_cnt = int(repaired_roi.sum())
    rem_err_cnt = int(rem_err_roi.sum())
    new_err_cnt = int(new_err_roi.sum())
    out_roi_err_cnt = int(out_roi_err.sum())

    if base_err_cnt > 0:
        local_repair_rate: float | None = round(repaired_cnt / float(base_err_cnt), 6)
        net_error_reduction: float | None = round((base_err_cnt - rem_err_cnt) / float(base_err_cnt), 6)
    else:
        local_repair_rate = None
        net_error_reduction = None
        not_applicable["localRepairRate"] = "zero_baseline_error_voxels_in_roi"

    return {
        "ok": True,
        "caseId": case_id,
        "tier": tier,
        "targetKind": target_kind,
        "hasGroundTruth": True,
        "gtIsolation": gt_isolation,
        "spacingMm": [round(float(s), 6) for s in ref_img.GetSpacing()],
        "dimensionsXYZ": [int(v) for v in ref_img.GetSize()],
        "voxelCounts": {
            "reference": int(ref_b.sum()),
            "baseline": int(base_b.sum()),
            "candidate": int(cand_b.sum()),
        },
        "dice3d": {
            "baseline": dice_base,
            "candidate": dice_cand,
            "delta": dice_delta,
        },
        "hd95Mm": {
            "baseline": hd95_base,
            "candidate": hd95_cand,
            "delta": hd95_delta,
        },
        "lesionRecall": {
            "baseline": det_base["lesionRecall"],
            "candidate": det_cand["lesionRecall"],
            "delta": recall_delta,
            "referenceComponentCount": det_cand["referenceComponentCount"],
            "baselineDetectedCount": det_base["detectedReferenceComponents"],
            "candidateDetectedCount": det_cand["detectedReferenceComponents"],
        },
        "falsePositiveCount": {
            "baseline": det_base["falsePositiveCount"],
            "candidate": det_cand["falsePositiveCount"],
            "delta": det_cand["falsePositiveCount"] - det_base["falsePositiveCount"],
        },
        "clDice": cl_dice_block,
        "localRepairRate": local_repair_rate,
        "netRoiErrorReductionRate": net_error_reduction,
        "roiAudit": {
            "inRoiModifiedVoxels": in_roi_mod,
            "outOfRoiModifiedVoxels": out_roi_mod,
            "baselineErrorVoxelsInRoi": base_err_cnt,
            "repairedVoxelsInRoi": repaired_cnt,
            "remainingErrorVoxelsInRoi": rem_err_cnt,
            "newlyIntroducedErrorVoxelsInRoi": new_err_cnt,
            "outOfRoiErrorIntroducedVoxels": out_roi_err_cnt,
        },
        "notApplicableReasons": not_applicable,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="MS-69 Isolated Spatial Evaluation Process")
    parser.add_argument("--input", help="Path to JSON evaluation request file (reads stdin if omitted)")
    parser.add_argument("--output", help="Optional path to write JSON result")
    args = parser.parse_args()

    try:
        if args.input:
            with open(args.input, "r", encoding="utf-8") as fh:
                req = json.load(fh)
        else:
            req = json.load(sys.stdin)

        result = evaluate_request(req)
        payload = json.dumps(result, indent=2) + "\n"
        if args.output:
            with open(args.output, "w", encoding="utf-8") as fh:
                fh.write(payload)
        sys.stdout.write(payload)
        return 0
    except PermissionError as exc:
        err_payload = json.dumps({"ok": False, "error": "GROUND_TRUTH_ISOLATION_VIOLATION", "message": str(exc)}) + "\n"
        sys.stdout.write(err_payload)
        return 2
    except Exception as exc:  # noqa: BLE001
        err_payload = json.dumps({"ok": False, "error": "EVALUATION_ERROR", "message": str(exc)}) + "\n"
        sys.stdout.write(err_payload)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
