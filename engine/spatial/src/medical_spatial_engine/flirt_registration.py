"""Pure-NumPy FSL FLIRT -> LPS 4x4 registration converter and DWI bvec rotation helper.

Implements Medical Spatial v2 Ticket D4 Stages 3 & 4 (docs/implementation-plan-v2.md §4.4):
- Pure NumPy only (ZERO SimpleITK, VTK, or bundled FSL executable dependencies).
- Aligns strictly with `fslpy` (`fsl.transform.flirt`) and FSL `convert_xfm` conventions:
  1. Converts canonical LPS affines to NIfTI RAS+: `M_ras = diag(-1, -1, 1, 1) @ M_lps`.
  2. Computes column physical spacings `(sx, sy, sz) = ||M_ras[:3, col]||_2`.
  3. Determines individual volume handedness from `det(M_ras[:3, :3])`:
     - Radiological (`det < 0`): `S_fsl = diag(sx, sy, sz, 1)`
     - Neurological (`det > 0`): X-axis flipped!
       `S_fsl = [[-sx, 0, 0, (nx - 1) * sx], [0, sy, 0, 0], [0, 0, sz, 0], [0, 0, 0, 1]]`
  4. Computes exact patient-LPS transforms:
     `movingToFixedLPS = M_dst_lps @ inv(S_dst) @ F @ S_src @ inv(M_src_lps)`
     `fixedToMovingLPS = inv(movingToFixedLPS)`
  5. Verifies matrix invertibility, `||M @ M_inv - I||_max <= 1e-6`, and corner round-trip error.
- Provides Stage 4 pure-NumPy DWI bvec polar rotation helper `rotate_bvecs_by_registration()`,
  extracting the proper rotational component `R` via SVD polar decomposition, unit-normalizing
  non-zero diffusion gradients, and preserving `b0` zero vectors verbatim.
"""

from __future__ import annotations

import datetime
import math
from collections.abc import Sequence
from typing import Any

import numpy as np

from .dicom_decode import _norm_zero, sanitize_public_text
from .geometry import (
    AFFINE_SINGULARITY_EPSILON,
    SCHEMA_VERSION,
    GeometryValidationError,
    apply_affine_4x4,
    check_schema_version,
    euclidean_distance_3d,
    invert_affine_4x4,
    validate_regular_grid,
)

RAS_TO_LPS_4X4 = np.diag([-1.0, -1.0, 1.0, 1.0]).astype(np.float64)
MATRIX_INVERSE_TOLERANCE = 1e-6
AFFINE_BOTTOM_ROW_TOLERANCE = 1e-5
BVEC_ZERO_NORM_EPSILON = 1e-12


class FlirtRegistrationError(Exception):
    """Structured path-redacted error for FSL FLIRT registration conversion."""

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
            f"FLIRT registration operation failed with {code}.",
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


def _mat_to_list(mat: np.ndarray) -> list[float]:
    return [_norm_zero(float(v)) for v in mat.reshape(16)]


def parse_flirt_matrix_text(text: str) -> np.ndarray:
    """Parse standard 4-line whitespace-delimited FSL FLIRT `.mat` text into a 4x4 float64 matrix."""
    if not isinstance(text, str) or not text.strip():
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            "FLIRT matrix text must be a non-empty 4x4 whitespace-delimited matrix.",
            details={"reason": "EMPTY_FLIRT_MATRIX_TEXT"},
        )

    lines = [line.strip() for line in text.strip().splitlines() if line.strip()]
    if len(lines) != 4:
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            f"FLIRT .mat text must contain exactly 4 non-empty rows, got {len(lines)}.",
            details={"reason": "INVALID_FLIRT_MATRIX_ROWS", "rowCount": len(lines)},
        )

    values: list[float] = []
    for row_idx, line in enumerate(lines):
        tokens = line.split()
        if len(tokens) != 4:
            raise FlirtRegistrationError(
                "INVALID_ARGUMENT",
                f"FLIRT .mat row {row_idx} must contain exactly 4 numeric columns, got {len(tokens)}.",
                details={
                    "reason": "INVALID_FLIRT_MATRIX_COLS",
                    "rowIndex": row_idx,
                    "columnCount": len(tokens),
                },
            )
        for col_idx, tok in enumerate(tokens):
            try:
                val = float(tok)
            except ValueError as exc:
                raise FlirtRegistrationError(
                    "INVALID_ARGUMENT",
                    f"FLIRT .mat entry at row {row_idx}, col {col_idx} is not a valid number.",
                    details={
                        "reason": "NON_NUMERIC_FLIRT_ENTRY",
                        "rowIndex": row_idx,
                        "colIndex": col_idx,
                    },
                ) from exc
            if not math.isfinite(val):
                raise FlirtRegistrationError(
                    "INVALID_ARGUMENT",
                    f"FLIRT .mat entry at row {row_idx}, col {col_idx} must be finite.",
                    details={
                        "reason": "NON_FINITE_FLIRT_ENTRY",
                        "rowIndex": row_idx,
                        "colIndex": col_idx,
                    },
                )
            values.append(val)

    return validate_flirt_matrix_array(values)


def validate_flirt_matrix_array(matrix: Sequence[float] | np.ndarray) -> np.ndarray:
    """Validate a 16-element or 4x4 affine FSL FLIRT matrix (finite, bottom row [0,0,0,1], invertible)."""
    try:
        arr = np.asarray(matrix, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            "FLIRT matrix must contain 16 finite numeric entries.",
            details={"reason": "INVALID_FLIRT_MATRIX_TYPE"},
        ) from exc

    if arr.shape == (16,):
        arr = arr.reshape((4, 4))
    elif arr.shape != (4, 4):
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            f"FLIRT matrix must have 16 elements or shape (4, 4), got shape {list(arr.shape)}.",
            details={"reason": "INVALID_FLIRT_MATRIX_SHAPE"},
        )

    if not bool(np.all(np.isfinite(arr))):
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            "FLIRT matrix contains NaN or infinite values.",
            details={"reason": "NON_FINITE_FLIRT_MATRIX"},
        )

    expected_bottom = np.array([0.0, 0.0, 0.0, 1.0], dtype=np.float64)
    bottom_delta = float(np.max(np.abs(arr[3, :] - expected_bottom)))
    if bottom_delta > AFFINE_BOTTOM_ROW_TOLERANCE:
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            f"FLIRT matrix bottom row must be [0, 0, 0, 1] for an affine transform (max delta {bottom_delta:.3e}).",
            details={
                "reason": "NON_AFFINE_FLIRT_MATRIX",
                "bottomRowMaxDelta": bottom_delta,
            },
        )

    mat = arr.copy()
    mat[3, :] = expected_bottom

    det = float(np.linalg.det(mat[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            f"FLIRT 3x3 linear matrix is singular or non-invertible (det={det:.3e}).",
            details={
                "reason": "SINGULAR_FLIRT_MATRIX",
                "determinant": det if math.isfinite(det) else None,
            },
        )
    return mat


def compute_fsl_scaled_voxel_matrix(
    voxel_to_lps: np.ndarray,
    dimensions_xyz: tuple[int, int, int],
) -> tuple[np.ndarray, str, bool]:
    """Build exact FSL scaled-voxel scaling matrix `S_fsl` from canonical LPS affine + dimensionsXYZ.

    Returns `(S_fsl, handedness, x_axis_flip_applied)` where:
    - `handedness` is `"radiological"` (`det(M_ras[:3,:3]) < 0`, no X-flip)
      or `"neurological"` (`det(M_ras[:3,:3]) > 0`, X-axis flipped `i' = (nx - 1) - i`).
    """
    m_lps = np.asarray(voxel_to_lps, dtype=np.float64).reshape((4, 4))
    m_ras = RAS_TO_LPS_4X4 @ m_lps
    det_ras = float(np.linalg.det(m_ras[:3, :3]))
    if not math.isfinite(det_ras) or abs(det_ras) <= AFFINE_SINGULARITY_EPSILON:
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            "Volume voxel-to-world affine is singular and cannot be used for FLIRT conversion.",
            details={"reason": "SINGULAR_VOLUME_AFFINE"},
        )

    sx = float(np.linalg.norm(m_ras[:3, 0]))
    sy = float(np.linalg.norm(m_ras[:3, 1]))
    sz = float(np.linalg.norm(m_ras[:3, 2]))
    if (
        sx <= AFFINE_SINGULARITY_EPSILON
        or sy <= AFFINE_SINGULARITY_EPSILON
        or sz <= AFFINE_SINGULARITY_EPSILON
    ):
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            "Volume voxel spacing is degenerate and cannot be used for FLIRT conversion.",
            details={"reason": "DEGENERATE_VOLUME_SPACING"},
        )

    nx = int(dimensions_xyz[0])
    if nx < 1:
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            f"Volume x-dimension must be >= 1, got {nx}.",
            details={"reason": "INVALID_DIMENSIONS"},
        )

    if det_ras < 0.0:
        # Radiological storage order (det(M_ras) < 0): direct positive voxel scaling
        s_fsl = np.diag([sx, sy, sz, 1.0]).astype(np.float64)
        return s_fsl, "radiological", False

    # Neurological storage order (det(M_ras) > 0): FSL flips the X-axis index i' = (nx - 1) - i
    s_fsl = np.array(
        [
            [-sx, 0.0, 0.0, float(nx - 1) * sx],
            [0.0, sy, 0.0, 0.0],
            [0.0, 0.0, sz, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    return s_fsl, "neurological", True


def convert_flirt_to_lps(
    *,
    moving_grid: dict[str, Any],
    fixed_grid: dict[str, Any],
    flirt_matrix: Sequence[float] | np.ndarray | None = None,
    flirt_matrix_text: str | None = None,
    transform_type: str = "affine",
) -> dict[str, Any]:
    """Convert an FSL FLIRT 4x4 matrix into exact invertible patient-LPS mm 4x4 transforms."""
    try:
        fixed_valid = validate_regular_grid(fixed_grid)
        moving_valid = validate_regular_grid(moving_grid)
    except GeometryValidationError as exc:
        raise FlirtRegistrationError(
            exc.code,
            exc.message,
            details=exc.details,
            retryable=exc.retryable,
            suggestions=exc.suggestions,
        ) from exc

    if (flirt_matrix is None) == (flirt_matrix_text is None):
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            'Specify exactly one of "flirtMatrix" or "flirtMatrixText".',
            details={"reason": "AMBIGUOUS_FLIRT_INPUT"},
        )

    if flirt_matrix_text is not None:
        f_mat = parse_flirt_matrix_text(flirt_matrix_text)
    else:
        assert flirt_matrix is not None
        f_mat = validate_flirt_matrix_array(flirt_matrix)

    if transform_type not in ("rigid", "affine"):
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            f'transformType must be "rigid" or "affine", got "{transform_type}".',
            details={"field": "transformType"},
        )

    m_src_lps = np.asarray(moving_valid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    m_dst_lps = np.asarray(fixed_valid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    dims_src = tuple(int(v) for v in moving_valid["dimensionsXYZ"])
    dims_dst = tuple(int(v) for v in fixed_valid["dimensionsXYZ"])

    s_src, moving_handedness, x_flip_moving = compute_fsl_scaled_voxel_matrix(
        m_src_lps, dims_src
    )
    s_dst, fixed_handedness, x_flip_fixed = compute_fsl_scaled_voxel_matrix(
        m_dst_lps, dims_dst
    )

    try:
        inv_s_dst = invert_affine_4x4(s_dst)
        inv_m_src_lps = invert_affine_4x4(m_src_lps)
    except GeometryValidationError as exc:
        raise FlirtRegistrationError(
            exc.code,
            exc.message,
            details=exc.details,
        ) from exc

    # Exact FLIRT -> patient LPS transformation chain:
    # p_dst_lps = M_dst_lps @ inv(S_dst) @ F @ S_src @ inv(M_src_lps) @ p_src_lps
    moving_to_fixed_lps = m_dst_lps @ inv_s_dst @ f_mat @ s_src @ inv_m_src_lps
    moving_to_fixed_lps[3, :] = [0.0, 0.0, 0.0, 1.0]

    det_m2f = float(np.linalg.det(moving_to_fixed_lps[:3, :3]))
    if not math.isfinite(det_m2f) or abs(det_m2f) <= AFFINE_SINGULARITY_EPSILON:
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            f"Converted LPS registration matrix is singular (det={det_m2f:.3e}).",
            details={"reason": "SINGULAR_LPS_REGISTRATION"},
        )

    if transform_type == "rigid":
        r_mat = moving_to_fixed_lps[:3, :3]
        ortho_err = float(np.max(np.abs(r_mat.T @ r_mat - np.eye(3, dtype=np.float64))))
        if det_m2f <= 0.0 or not math.isfinite(ortho_err) or ortho_err > 1e-3:
            raise FlirtRegistrationError(
                "INVALID_ARGUMENT",
                f'FLIRT matrix is not a proper rigid transform (det={det_m2f:.6f}, ||R^T R - I||_max={ortho_err:.3e}). Use transformType="affine" for scaled/sheared matrices.',
                details={
                    "reason": "NON_RIGID_FLIRT_MATRIX",
                    "determinant": det_m2f,
                    "orthogonalityMaxError": ortho_err,
                },
            )

    try:
        fixed_to_moving_lps = invert_affine_4x4(moving_to_fixed_lps)
    except GeometryValidationError as exc:
        raise FlirtRegistrationError(
            exc.code,
            exc.message,
            details=exc.details,
        ) from exc
    fixed_to_moving_lps[3, :] = [0.0, 0.0, 0.0, 1.0]

    eye4 = np.eye(4, dtype=np.float64)
    err_fwd = float(np.max(np.abs(moving_to_fixed_lps @ fixed_to_moving_lps - eye4)))
    err_bwd = float(np.max(np.abs(fixed_to_moving_lps @ moving_to_fixed_lps - eye4)))
    matrix_inv_max_err = max(err_fwd, err_bwd)
    if not math.isfinite(matrix_inv_max_err) or matrix_inv_max_err > MATRIX_INVERSE_TOLERANCE:
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            f"Converted LPS registration inverse accuracy ({matrix_inv_max_err:.3e}) exceeds tolerance {MATRIX_INVERSE_TOLERANCE:.1e}.",
            details={
                "reason": "ILL_CONDITIONED_FLIRT_REGISTRATION",
                "matrixInverseMaxError": matrix_inv_max_err,
                "tolerance": MATRIX_INVERSE_TOLERANCE,
            },
        )

    # Evaluate corner LPS round-trip error across all 8 corners of the moving volume
    mx, my, mz = dims_src
    max_corner_rt_mm = 0.0
    for cx in (0, max(0, mx - 1)):
        for cy in (0, max(0, my - 1)):
            for cz in (0, max(0, mz - 1)):
                p_src = apply_affine_4x4(m_src_lps, [float(cx), float(cy), float(cz)])
                p_dst = apply_affine_4x4(moving_to_fixed_lps, p_src)
                p_back = apply_affine_4x4(fixed_to_moving_lps, p_dst)
                max_corner_rt_mm = max(
                    max_corner_rt_mm, euclidean_distance_3d(p_src, p_back)
                )

    computed_at = (
        datetime.datetime.now(datetime.timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "status": "ok",
        "fixedFrameId": str(fixed_valid["spatial"]["frameId"]),
        "movingFrameId": str(moving_valid["spatial"]["frameId"]),
        "transformType": transform_type,
        "sourceMethod": "fsl-flirt",
        "metric": "external-flirt",
        "flirtMatrix": _mat_to_list(f_mat),
        "movingToFixedLPS": _mat_to_list(moving_to_fixed_lps),
        "fixedToMovingLPS": _mat_to_list(fixed_to_moving_lps),
        "movingHandedness": moving_handedness,
        "fixedHandedness": fixed_handedness,
        "xAxisFlipAppliedMoving": x_flip_moving,
        "xAxisFlipAppliedFixed": x_flip_fixed,
        "determinantMovingToFixed": _norm_zero(det_m2f),
        "matrixInverseMaxError": _norm_zero(matrix_inv_max_err),
        "inverseRoundTripMaxErrorMm": _norm_zero(max_corner_rt_mm),
        "computedAt": computed_at,
    }


def run_spatial_import_flirt_operation(raw_payload: Any) -> dict[str, Any]:
    """Worker entrypoint for `spatial.importFlirtRegistration` (pure NumPy, zero VTK/SimpleITK)."""
    try:
        check_schema_version(raw_payload, SCHEMA_VERSION)
    except GeometryValidationError as exc:
        raise FlirtRegistrationError(
            exc.code, exc.message, details=exc.details, suggestions=exc.suggestions
        ) from exc

    return convert_flirt_to_lps(
        moving_grid=raw_payload.get("movingGrid"),
        fixed_grid=raw_payload.get("fixedGrid"),
        flirt_matrix=raw_payload.get("flirtMatrix"),
        flirt_matrix_text=raw_payload.get("flirtMatrixText"),
        transform_type=str(raw_payload.get("transformType") or "affine"),
    )


def rotate_bvecs_by_registration(
    bvecs: Sequence[Sequence[float]] | np.ndarray,
    moving_to_fixed_lps: Sequence[float] | np.ndarray,
) -> np.ndarray:
    """Rotate DWI gradient direction vectors (`bvecs`, shape (N, 3)) using only the rotational
    component of a 4x4 LPS registration affine (SVD polar decomposition `A = R @ P`).

    - Extracts proper 3x3 rotation matrix `R` (`R^T @ R == I`, `det(R) == +1`), stripping
      scale and shear so diffusion directions remain pure unit vectors.
    - Preserves `b0` zero vectors (`||g||_2 <= 1e-12`) as exact `[0.0, 0.0, 0.0]`.
    - Unit-normalizes every non-zero rotated gradient vector.
    """
    arr = np.asarray(bvecs, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[1] != 3:
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            f"bvecs must have shape (N, 3), got {list(arr.shape)}.",
            details={"reason": "INVALID_BVECS_SHAPE"},
        )
    if not bool(np.all(np.isfinite(arr))):
        raise FlirtRegistrationError(
            "INVALID_ARGUMENT",
            "bvecs must contain only finite floating-point numbers.",
            details={"reason": "NON_FINITE_BVECS"},
        )

    mat = validate_flirt_matrix_array(moving_to_fixed_lps)
    linear = mat[:3, :3]
    det_linear = float(np.linalg.det(linear))
    if not math.isfinite(det_linear) or det_linear <= 0.0:
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            f"Cannot rotate DWI bvecs using a reflected/mirrored registration matrix (det={det_linear:.6f} <= 0).",
            details={
                "reason": "REFLECTED_REGISTRATION_MATRIX",
                "determinant": det_linear if math.isfinite(det_linear) else None,
            },
        )

    # Polar decomposition via SVD: linear = U @ diag(S) @ Vt -> closest proper rotation matrix R = U @ Vt.
    u_mat, _s_vals, vt_mat = np.linalg.svd(linear)
    rot = u_mat @ vt_mat
    if float(np.linalg.det(rot)) < 0.0:
        raise FlirtRegistrationError(
            "SPATIAL_MISMATCH",
            "Polar decomposition produced an improper reflection matrix; refusing to rotate DWI bvecs.",
            details={"reason": "IMPROPER_ROTATION_MATRIX"},
        )

    out = np.zeros_like(arr, dtype=np.float64)
    for idx in range(arr.shape[0]):
        vec = arr[idx]
        norm_in = float(np.linalg.norm(vec))
        if norm_in <= BVEC_ZERO_NORM_EPSILON:
            out[idx] = [0.0, 0.0, 0.0]
            continue
        rotated = rot @ vec
        norm_out = float(np.linalg.norm(rotated))
        if norm_out <= BVEC_ZERO_NORM_EPSILON:
            out[idx] = [0.0, 0.0, 0.0]
        else:
            unit_vec = rotated / norm_out
            out[idx] = [
                _norm_zero(float(unit_vec[0])),
                _norm_zero(float(unit_vec[1])),
                _norm_zero(float(unit_vec[2])),
            ]
    return out
