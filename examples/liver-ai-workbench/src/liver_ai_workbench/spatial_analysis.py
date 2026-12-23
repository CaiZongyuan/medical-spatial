"""Liver spatial analysis ported from liver-atlas into patient LPS mm coordinates.

Implements three high-value research analyses on arbitrary 3D ZYX masks + 4x4 LPS affine:
1. Lesion prediction audit: per-lesion AI coverage, missed-lesion flagging, overlap-aware union
   vs naive sum volume (preventing double-counting nested/overlapping labels), and Dice score.
2. Vessel centerline & lesion risk tracing: 3D Lee skeletonization, local vessel radius via EDT,
   shortest-path tree from the widest root in each connected component, nearest lesion-to-vessel
   anchor distance (mm), and missed AI vessel segments along the traced path.
3. Couinaud segment resection A/B simulation: retained liver volume/fraction and union lesion
   burden inside the retained liver for arbitrary segment-removal combinations.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np
from scipy import ndimage as ndi
from scipy.sparse.csgraph import connected_components, dijkstra
from scipy.spatial import cKDTree
from skimage.morphology import skeletonize


def voxel_volume_mm3(voxel_to_world_lps: np.ndarray) -> float:
    mat = np.asarray(voxel_to_world_lps, dtype=np.float64).reshape((4, 4))
    det = abs(float(np.linalg.det(mat[:3, :3])))
    if det <= 0.0 or not np.isfinite(det):
        raise ValueError("voxel_to_world_lps must have a finite non-zero determinant.")
    return det


def spacing_zyx_from_affine(voxel_to_world_lps: np.ndarray) -> tuple[float, float, float]:
    mat = np.asarray(voxel_to_world_lps, dtype=np.float64).reshape((4, 4))
    sx = float(np.linalg.norm(mat[:3, 0]))
    sy = float(np.linalg.norm(mat[:3, 1]))
    sz = float(np.linalg.norm(mat[:3, 2]))
    return (sz, sy, sx)


def zyx_points_to_lps(points_zyx: np.ndarray, voxel_to_world_lps: np.ndarray) -> np.ndarray:
    """Convert an (N, 3) array of [z, y, x] voxel indices to (N, 3) patient LPS mm coordinates."""
    pts = np.asarray(points_zyx, dtype=np.float64).reshape((-1, 3))
    if pts.shape[0] == 0:
        return np.zeros((0, 3), dtype=np.float64)
    mat = np.asarray(voxel_to_world_lps, dtype=np.float64).reshape((4, 4))
    xyz = pts[:, [2, 1, 0]]
    return xyz @ mat[:3, :3].T + mat[:3, 3]


def _dice_score(a: np.ndarray, b: np.ndarray) -> float:
    a_n = int(np.count_nonzero(a))
    b_n = int(np.count_nonzero(b))
    if a_n == 0 and b_n == 0:
        return 1.0
    if a_n == 0 or b_n == 0:
        return 0.0
    inter = int(np.count_nonzero(a & b))
    return float(2.0 * inter / (a_n + b_n))


def audit_lesion_predictions(
    *,
    lesions: Sequence[tuple[str, np.ndarray]],
    predicted_tumor_zyx: np.ndarray,
    voxel_to_world_lps: np.ndarray,
    couinaud_segments_zyx: np.ndarray | None = None,
    portal_mask_zyx: np.ndarray | None = None,
    hepatic_mask_zyx: np.ndarray | None = None,
) -> dict[str, Any]:
    """Audit AI tumor predictions against individual (possibly overlapping) reference lesion masks."""
    pred = np.asarray(predicted_tumor_zyx, dtype=bool)
    vox_mm3 = voxel_volume_mm3(voxel_to_world_lps)
    vox_ml = vox_mm3 / 1000.0

    portal_tree = (
        cKDTree(zyx_points_to_lps(np.argwhere(portal_mask_zyx), voxel_to_world_lps))
        if portal_mask_zyx is not None and np.any(portal_mask_zyx)
        else None
    )
    hepatic_tree = (
        cKDTree(zyx_points_to_lps(np.argwhere(hepatic_mask_zyx), voxel_to_world_lps))
        if hepatic_mask_zyx is not None and np.any(hepatic_mask_zyx)
        else None
    )

    union_ref = np.zeros(pred.shape, dtype=bool)
    naive_sum_voxels = 0
    rows: list[dict[str, Any]] = []
    missed_ids: list[str] = []

    for label, raw_mask in lesions:
        mask = np.asarray(raw_mask, dtype=bool)
        voxels = int(np.count_nonzero(mask))
        naive_sum_voxels += voxels
        union_ref |= mask

        hit = int(np.count_nonzero(mask & pred))
        coverage = float(hit / voxels) if voxels > 0 else 0.0
        missed = voxels > 0 and hit == 0
        if missed:
            missed_ids.append(label)

        coords_zyx = np.argwhere(mask)
        if coords_zyx.shape[0] > 0:
            centroid_zyx = coords_zyx.mean(axis=0)
            centroid_xyz = [
                round(float(centroid_zyx[2]), 2),
                round(float(centroid_zyx[1]), 2),
                round(float(centroid_zyx[0]), 2),
            ]
            centroid_lps = [
                round(float(v), 3)
                for v in zyx_points_to_lps(centroid_zyx.reshape(1, 3), voxel_to_world_lps)[0]
            ]
            # Peak slice by lesion area
            z_vals, z_counts = np.unique(coords_zyx[:, 0], return_counts=True)
            peak_z = int(z_vals[int(np.argmax(z_counts))])
            lps_pts = zyx_points_to_lps(coords_zyx, voxel_to_world_lps)
            portal_mm = (
                round(float(portal_tree.query(lps_pts, k=1)[0].min()), 2)
                if portal_tree is not None
                else None
            )
            hepatic_mm = (
                round(float(hepatic_tree.query(lps_pts, k=1)[0].min()), 2)
                if hepatic_tree is not None
                else None
            )
        else:
            centroid_xyz = [0.0, 0.0, 0.0]
            centroid_lps = [0.0, 0.0, 0.0]
            peak_z = 0
            portal_mm = None
            hepatic_mm = None

        segment_breakdown: dict[str, int] = {}
        if couinaud_segments_zyx is not None and voxels > 0:
            seg_vals = couinaud_segments_zyx[mask]
            for seg_id in range(1, 9):
                cnt = int(np.count_nonzero(seg_vals == seg_id))
                if cnt > 0:
                    segment_breakdown[f"S{seg_id}"] = cnt

        rows.append(
            {
                "label": label,
                "voxelCount": voxels,
                "volumeMl": round(voxels * vox_ml, 3),
                "aiHitVoxels": hit,
                "aiCoverage": round(coverage, 4),
                "missedByAi": missed,
                "peakSliceZ": peak_z,
                "centroidXYZ": centroid_xyz,
                "centroidLPS": centroid_lps,
                "nearestPortalMm": portal_mm,
                "nearestHepaticMm": hepatic_mm,
                "couinaudVoxels": segment_breakdown,
            }
        )

    union_voxels = int(np.count_nonzero(union_ref))
    pred_voxels = int(np.count_nonzero(pred))
    union_hit = int(np.count_nonzero(union_ref & pred))
    double_counted_voxels = max(0, naive_sum_voxels - union_voxels)

    return {
        "lesionCount": len(rows),
        "missedCount": len(missed_ids),
        "missedLesions": missed_ids,
        "naiveSumVolumeMl": round(naive_sum_voxels * vox_ml, 2),
        "unionReferenceVolumeMl": round(union_voxels * vox_ml, 2),
        "doubleCountedOverlapMl": round(double_counted_voxels * vox_ml, 2),
        "predictedTumorVolumeMl": round(pred_voxels * vox_ml, 2),
        "unionHitVoxels": union_hit,
        "unionReferenceVoxels": union_voxels,
        "predictedTumorVoxels": pred_voxels,
        "unionDice": round(_dice_score(union_ref, pred), 5),
        "unionRecall": round(float(union_hit / union_voxels), 4) if union_voxels > 0 else 0.0,
        "unionPrecision": round(float(union_hit / pred_voxels), 4) if pred_voxels > 0 else 0.0,
        "lesions": rows,
    }


def _trace_single_vessel_tree(
    vessel_mask_zyx: np.ndarray,
    *,
    predicted_vessels_zyx: np.ndarray | None,
    lesions: Sequence[tuple[str, np.ndarray]],
    voxel_to_world_lps: np.ndarray,
) -> dict[str, Any]:
    vessel = np.asarray(vessel_mask_zyx, dtype=bool)
    if not np.any(vessel):
        return {
            "vesselVoxelCount": 0,
            "skeletonPointCount": 0,
            "componentCount": 0,
            "routes": [],
        }

    spacing_zyx = spacing_zyx_from_affine(voxel_to_world_lps)
    voxels_zyx = np.argwhere(vessel)
    voxels_lps = zyx_points_to_lps(voxels_zyx, voxel_to_world_lps)
    surface_tree = cKDTree(voxels_lps)

    skel_mask = skeletonize(vessel, method="lee")
    skel_zyx = np.argwhere(skel_mask)
    if skel_zyx.shape[0] == 0:
        skel_zyx = voxels_zyx[:1]
    skel_lps = zyx_points_to_lps(skel_zyx, voxel_to_world_lps)
    skel_tree = cKDTree(skel_lps)

    # 26-connected skeleton graph weighted by Euclidean distance in patient LPS mm
    voxel_tree = cKDTree(skel_zyx.astype(np.float64))
    graph = voxel_tree.sparse_distance_matrix(voxel_tree, max_distance=1.74, output_type="coo_matrix")
    if graph.nnz > 0:
        edge_vecs = skel_lps[graph.row] - skel_lps[graph.col]
        graph.data = np.linalg.norm(edge_vecs, axis=1)
    graph_csr = graph.tocsr()
    graph_csr.eliminate_zeros()

    comp_count, comp_labels = connected_components(graph_csr, directed=False)
    radius_map = ndi.distance_transform_edt(vessel, sampling=spacing_zyx)
    skel_radii = radius_map[tuple(skel_zyx.T)]

    pred_bool = (
        np.asarray(predicted_vessels_zyx, dtype=bool)
        if predicted_vessels_zyx is not None
        else None
    )

    routes: list[dict[str, Any]] = []
    for label, lesion_mask in lesions:
        lesion_zyx = np.argwhere(np.asarray(lesion_mask, dtype=bool))
        if lesion_zyx.shape[0] == 0:
            continue
        lesion_lps = zyx_points_to_lps(lesion_zyx, voxel_to_world_lps)
        dists, nearest_idx = surface_tree.query(lesion_lps, k=1)
        best_i = int(np.argmin(dists))
        min_mm = float(dists[best_i])
        target_zyx = lesion_zyx[best_i]
        target_lps = lesion_lps[best_i]
        vessel_zyx = voxels_zyx[int(nearest_idx[best_i])]
        vessel_lps = voxels_lps[int(nearest_idx[best_i])]

        _, anchor_idx = skel_tree.query(vessel_lps, k=1)
        anchor = int(anchor_idx)
        comp_nodes = np.flatnonzero(comp_labels == comp_labels[anchor])
        root = int(comp_nodes[int(np.argmax(skel_radii[comp_nodes]))])

        costs, predecessors = dijkstra(
            graph_csr,
            directed=False,
            indices=root,
            return_predecessors=True,
        )

        # Follow shortest-path tree from widest root through anchor to deepest descendant
        children: dict[int, list[int]] = {}
        for node in comp_nodes:
            parent = int(predecessors[int(node)])
            if int(node) != root and parent >= 0:
                children.setdefault(parent, []).append(int(node))
        subtree = [anchor]
        idx_ptr = 0
        while idx_ptr < len(subtree):
            u = subtree[idx_ptr]
            idx_ptr += 1
            subtree.extend(children.get(u, []))

        tip = max(subtree, key=lambda node: float(costs[node]) if np.isfinite(costs[node]) else -1.0)
        path_nodes = [tip]
        guard = 0
        while path_nodes[-1] != root and guard < len(comp_nodes) + 2:
            parent = int(predecessors[path_nodes[-1]])
            if parent < 0:
                break
            path_nodes.append(parent)
            guard += 1
        path_nodes.reverse()

        anchor_pos = path_nodes.index(anchor) if anchor in path_nodes else 0
        path_zyx_arr = skel_zyx[path_nodes]
        path_lps_arr = skel_lps[path_nodes]
        path_radii = skel_radii[path_nodes]

        if pred_bool is not None:
            missing_flags = (~pred_bool[tuple(path_zyx_arr.T)]).astype(int).tolist()
        else:
            missing_flags = [0] * len(path_nodes)

        routes.append(
            {
                "lesionLabel": label,
                "minDistanceMm": round(min_mm, 3),
                "targetVoxelXYZ": [int(target_zyx[2]), int(target_zyx[1]), int(target_zyx[0])],
                "targetLPS": [round(float(v), 3) for v in target_lps],
                "vesselVoxelXYZ": [int(vessel_zyx[2]), int(vessel_zyx[1]), int(vessel_zyx[0])],
                "vesselLPS": [round(float(v), 3) for v in vessel_lps],
                "anchorIndex": int(anchor_pos),
                "pathLengthMm": round(float(costs[tip]), 2) if np.isfinite(costs[tip]) else 0.0,
                "pointCount": len(path_nodes),
                "missingPointCount": int(sum(missing_flags)),
                "pathLPS": [[round(float(c), 2) for c in row] for row in path_lps_arr],
                "pathSliceZ": [int(row[0]) for row in path_zyx_arr],
                "pathRadiusMm": [round(float(r), 2) for r in path_radii],
                "missingInAi": missing_flags,
            }
        )

    return {
        "vesselVoxelCount": int(voxels_zyx.shape[0]),
        "skeletonPointCount": int(skel_zyx.shape[0]),
        "componentCount": int(comp_count),
        "routes": routes,
    }


def trace_vessel_risk_paths(
    *,
    portal_mask_zyx: np.ndarray | None,
    hepatic_mask_zyx: np.ndarray | None,
    predicted_vessels_zyx: np.ndarray | None,
    lesions: Sequence[tuple[str, np.ndarray]],
    voxel_to_world_lps: np.ndarray,
    liver_mask_zyx: np.ndarray | None = None,
) -> dict[str, Any]:
    """Trace portal & hepatic vessel centerlines and compute nearest risk routes to each lesion."""
    liver_bool = np.asarray(liver_mask_zyx, dtype=bool) if liver_mask_zyx is not None else None

    def _clip(mask: np.ndarray | None) -> np.ndarray | None:
        if mask is None:
            return None
        arr = np.asarray(mask, dtype=bool)
        return (arr & liver_bool) if liver_bool is not None else arr

    portal_clipped = _clip(portal_mask_zyx)
    hepatic_clipped = _clip(hepatic_mask_zyx)
    pred_clipped = _clip(predicted_vessels_zyx)

    result: dict[str, Any] = {}
    if portal_clipped is not None:
        result["portal"] = _trace_single_vessel_tree(
            portal_clipped,
            predicted_vessels_zyx=pred_clipped,
            lesions=lesions,
            voxel_to_world_lps=voxel_to_world_lps,
        )
    if hepatic_clipped is not None:
        result["hepatic"] = _trace_single_vessel_tree(
            hepatic_clipped,
            predicted_vessels_zyx=pred_clipped,
            lesions=lesions,
            voxel_to_world_lps=voxel_to_world_lps,
        )

    # Combined vessel AI coverage summary (if reference + prediction exist)
    if (portal_clipped is not None or hepatic_clipped is not None) and pred_clipped is not None:
        ref_union = np.zeros(pred_clipped.shape, dtype=bool)
        if portal_clipped is not None:
            ref_union |= portal_clipped
        if hepatic_clipped is not None:
            ref_union |= hepatic_clipped
        vox_ml = voxel_volume_mm3(voxel_to_world_lps) / 1000.0
        result["vesselCoverageSummary"] = {
            "referenceVesselVolumeMl": round(int(np.count_nonzero(ref_union)) * vox_ml, 2),
            "predictedVesselVolumeMl": round(int(np.count_nonzero(pred_clipped)) * vox_ml, 2),
            "dice": round(_dice_score(ref_union, pred_clipped), 4),
            "portalCoverage": (
                round(
                    float(
                        np.count_nonzero(portal_clipped & pred_clipped)
                        / max(1, int(np.count_nonzero(portal_clipped)))
                    ),
                    4,
                )
                if portal_clipped is not None
                else None
            ),
            "hepaticCoverage": (
                round(
                    float(
                        np.count_nonzero(hepatic_clipped & pred_clipped)
                        / max(1, int(np.count_nonzero(hepatic_clipped)))
                    ),
                    4,
                )
                if hepatic_clipped is not None
                else None
            ),
        }

    return result


def simulate_resection_plan(
    *,
    couinaud_segments_zyx: np.ndarray,
    removed_segments: Sequence[int],
    lesions: Sequence[tuple[str, np.ndarray]],
    voxel_to_world_lps: np.ndarray,
    liver_mask_zyx: np.ndarray | None = None,
    plan_name: str = "Custom",
) -> dict[str, Any]:
    """Compute retained liver volume and retained union lesion burden after removing Couinaud segments."""
    segs = np.asarray(couinaud_segments_zyx, dtype=np.uint8)
    vox_ml = voxel_volume_mm3(voxel_to_world_lps) / 1000.0
    removed_set = sorted({int(s) for s in removed_segments if 1 <= int(s) <= 8})

    valid_liver = (
        (np.asarray(liver_mask_zyx, dtype=bool) & (segs > 0))
        if liver_mask_zyx is not None
        else (segs > 0)
    )
    removed_mask = np.isin(segs, removed_set) & valid_liver
    retained_mask = valid_liver & (~removed_mask)

    total_liver_vox = int(np.count_nonzero(valid_liver))
    retained_liver_vox = int(np.count_nonzero(retained_mask))
    removed_liver_vox = int(np.count_nonzero(removed_mask))

    lesion_union_in_liver = np.zeros(segs.shape, dtype=bool)
    per_lesion_fate: list[dict[str, Any]] = []
    for label, raw_mask in lesions:
        lmask = np.asarray(raw_mask, dtype=bool) & valid_liver
        lvox = int(np.count_nonzero(lmask))
        lesion_union_in_liver |= lmask
        in_retained = int(np.count_nonzero(lmask & retained_mask))
        in_removed = int(np.count_nonzero(lmask & removed_mask))
        if lvox == 0:
            fate = "outside-liver"
        elif in_retained == 0:
            fate = "fully-resected"
        elif in_removed == 0:
            fate = "fully-retained"
        else:
            fate = "straddling"
        per_lesion_fate.append(
            {
                "label": label,
                "totalInLiverMl": round(lvox * vox_ml, 3),
                "retainedMl": round(in_retained * vox_ml, 3),
                "resectedMl": round(in_removed * vox_ml, 3),
                "fate": fate,
            }
        )

    retained_lesion_vox = int(np.count_nonzero(lesion_union_in_liver & retained_mask))
    removed_lesion_vox = int(np.count_nonzero(lesion_union_in_liver & removed_mask))

    segment_volumes_ml = {
        f"S{s}": round(int(np.count_nonzero(valid_liver & (segs == s))) * vox_ml, 2)
        for s in range(1, 9)
    }

    return {
        "planName": plan_name,
        "removedSegments": removed_set,
        "retainedSegments": [s for s in range(1, 9) if s not in removed_set],
        "totalLiverVolumeMl": round(total_liver_vox * vox_ml, 2),
        "retainedLiverVolumeMl": round(retained_liver_vox * vox_ml, 2),
        "resectedLiverVolumeMl": round(removed_liver_vox * vox_ml, 2),
        "retainedFraction": (
            round(float(retained_liver_vox / total_liver_vox), 4)
            if total_liver_vox > 0
            else 0.0
        ),
        "retainedLesionUnionVolumeMl": round(retained_lesion_vox * vox_ml, 2),
        "resectedLesionUnionVolumeMl": round(removed_lesion_vox * vox_ml, 2),
        "segmentVolumesMl": segment_volumes_ml,
        "lesionFates": per_lesion_fate,
        "disclaimer": (
            "Research geometric simulation only; cannot establish vascular invasion, "
            "functional liver remnant (FLR), or clinical surgical eligibility."
        ),
    }


def run_full_liver_analysis(
    *,
    voxel_to_world_lps: np.ndarray,
    liver_mask_zyx: np.ndarray,
    lesions: Sequence[tuple[str, np.ndarray]],
    predicted_tumor_zyx: np.ndarray | None = None,
    portal_mask_zyx: np.ndarray | None = None,
    hepatic_mask_zyx: np.ndarray | None = None,
    predicted_vessels_zyx: np.ndarray | None = None,
    couinaud_segments_zyx: np.ndarray | None = None,
    resection_plans: Mapping[str, Sequence[int]] | None = None,
) -> dict[str, Any]:
    """Run lesion audit, vessel risk path tracing, and Couinaud resection plan comparisons."""
    vox_mm3 = voxel_volume_mm3(voxel_to_world_lps)
    liver_vox = int(np.count_nonzero(liver_mask_zyx))

    pred_tumor = (
        np.asarray(predicted_tumor_zyx, dtype=bool)
        if predicted_tumor_zyx is not None
        else np.zeros(np.asarray(liver_mask_zyx).shape, dtype=bool)
    )
    lesion_audit = audit_lesion_predictions(
        lesions=lesions,
        predicted_tumor_zyx=pred_tumor,
        voxel_to_world_lps=voxel_to_world_lps,
        couinaud_segments_zyx=couinaud_segments_zyx,
        portal_mask_zyx=portal_mask_zyx,
        hepatic_mask_zyx=hepatic_mask_zyx,
    )

    vessel_tracing = trace_vessel_risk_paths(
        portal_mask_zyx=portal_mask_zyx,
        hepatic_mask_zyx=hepatic_mask_zyx,
        predicted_vessels_zyx=predicted_vessels_zyx,
        lesions=lesions,
        voxel_to_world_lps=voxel_to_world_lps,
        liver_mask_zyx=liver_mask_zyx,
    )

    plans_out: list[dict[str, Any]] = []
    if couinaud_segments_zyx is not None and np.any(couinaud_segments_zyx > 0):
        plan_defs = resection_plans or {
            "Plan A · Right Lobe (S5-S8)": [5, 6, 7, 8],
            "Plan B · Right Posterior (S6-S7)": [6, 7],
            "Plan C · Left Lateral (S2-S3)": [2, 3],
        }
        for name, seg_ids in plan_defs.items():
            plans_out.append(
                simulate_resection_plan(
                    couinaud_segments_zyx=couinaud_segments_zyx,
                    removed_segments=seg_ids,
                    lesions=lesions,
                    voxel_to_world_lps=voxel_to_world_lps,
                    liver_mask_zyx=liver_mask_zyx,
                    plan_name=name,
                )
            )

    return {
        "schemaVersion": 1,
        "coordinateSystem": "LPS",
        "unit": "mm",
        "voxelVolumeMm3": round(vox_mm3, 6),
        "liverVolumeMl": round(liver_vox * vox_mm3 / 1000.0, 2),
        "lesionAudit": lesion_audit,
        "vesselTracing": vessel_tracing,
        "resectionPlans": plans_out,
    }
