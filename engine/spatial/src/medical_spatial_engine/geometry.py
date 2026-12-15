"""Deterministic patient-space geometry & SimpleITK verification engine.

Matches @medical-spatial/contracts and @medical-spatial/spatial invariants:
- Zero-based voxel center indexing [x, y, z]
- Patient LPS coordinates in millimeters (mm)
- Logical grid dimensions in XYZ ([nx, ny, nz])
- Voxel arrays in ZYX memory order, X-fastest C-contiguous (offset = x + nx * (y + ny * z))
- Row-major 4x4 invertible finite affine voxelToWorld with bottom row [0, 0, 0, 1]
- RAS -> LPS parent-transform rule: apply parent transforms in RAS first, then negate X & Y
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

SCHEMA_VERSION = 1
AFFINE_SINGULARITY_EPSILON = 1e-12
AFFINE_BOTTOM_ROW_EPSILON = 1e-12
ORTHOGONALITY_EPSILON = 1e-6
DEFAULT_GEOMETRY_TOLERANCE_MM = 1e-4
DEFAULT_MAX_ALLOCATION_BYTES = 256 * 1024 * 1024  # 256 MiB

DTYPE_SPECS: dict[str, tuple[Any, int]] = {
    "uint8": (np.uint8, 1),
    "int16": (np.int16, 2),
    "uint16": (np.uint16, 2),
    "float32": (np.float32, 4),
}


class GeometryValidationError(Exception):
    """Structured pre-allocation spatial validation error (never leaks local paths)."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        suggestions: list[str] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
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


def _is_real_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _norm_zero(value: float) -> float:
    return 0.0 if value == 0.0 else float(value)


def _vec3(values: Any, label: str) -> list[float]:
    if not isinstance(values, (list, tuple)) or len(values) != 3:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"{label} must be a 3-element vector of finite numbers.",
        )
    out: list[float] = []
    for item in values:
        if not _is_finite_number(item):
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                f"{label} contains a non-finite or non-numeric coordinate.",
            )
        out.append(_norm_zero(float(item)))
    return out


def check_schema_version(payload: Any, supported: int = SCHEMA_VERSION) -> int:
    if not isinstance(payload, dict):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "Versioned contract payload must be a JSON object.",
            details={"expectedType": "object"},
            suggestions=[f"Provide a JSON object with schemaVersion: {supported}."],
        )

    version = payload.get("schemaVersion")
    if not _is_real_int(version):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "Contract payload is missing a valid integer schemaVersion.",
            details={"supportedSchemaVersion": supported},
            suggestions=[f"Set schemaVersion to {supported}."],
        )

    if version != supported:
        raise GeometryValidationError(
            "UNSUPPORTED_SCHEMA_VERSION",
            f"Unsupported schemaVersion {version}; this runtime supports schemaVersion {supported}.",
            details={
                "receivedSchemaVersion": version,
                "supportedSchemaVersion": supported,
            },
            suggestions=[
                f"Migrate the payload to schemaVersion {supported} or upgrade the runtime to a version supporting schemaVersion {version}."
            ],
        )
    return version


def validate_affine_4x4(matrix: Any, label: str = "voxelToWorld") -> np.ndarray:
    if not isinstance(matrix, (list, tuple)) or len(matrix) != 16:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"Invalid {label}: expected exactly 16 finite row-major numbers.",
            details={"field": label},
        )
    values: list[float] = []
    for item in matrix:
        if not _is_finite_number(item):
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                f"Invalid {label}: all 16 entries must be finite numbers.",
                details={"field": label},
            )
        values.append(float(item))

    mat = np.asarray(values, dtype=np.float64).reshape((4, 4))
    bottom = mat[3, :]
    if (
        abs(bottom[0]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(bottom[1]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(bottom[2]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(bottom[3] - 1.0) > AFFINE_BOTTOM_ROW_EPSILON
    ):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"Invalid {label}: bottom row must be [0, 0, 0, 1].",
            details={"field": label},
        )

    det = float(np.linalg.det(mat[:3, :3]))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"Invalid {label}: 3x3 linear block must be invertible (|det| > 1e-12).",
            details={"field": label},
        )
    return mat


def validate_spatial_reference(ref: Any) -> dict[str, Any]:
    if not isinstance(ref, dict):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "SpatialReference must be an object.",
        )
    kind = ref.get("kind")
    if kind == "patient":
        frame_id = ref.get("frameId")
        if not isinstance(frame_id, str) or not frame_id:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "PatientSpatialReference requires a non-empty frameId.",
            )
        if ref.get("coordinateSystem") != "LPS":
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "PatientSpatialReference coordinateSystem must be 'LPS'.",
            )
        if ref.get("unit") != "mm":
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "PatientSpatialReference unit must be 'mm'.",
            )
        dicom_uid = ref.get("dicomFrameOfReferenceUID")
        if dicom_uid is not None and (not isinstance(dicom_uid, str) or not dicom_uid):
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "dicomFrameOfReferenceUID must be a non-empty string when provided.",
            )
        return dict(ref)

    if kind == "slide":
        slide_id = ref.get("slideId")
        scan_rev = ref.get("scanRevision")
        if not isinstance(slide_id, str) or not slide_id:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "SlideSpatialReference requires a non-empty slideId.",
            )
        if not _is_real_int(scan_rev) or scan_rev < 1:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "SlideSpatialReference requires scanRevision >= 1.",
            )
        if ref.get("coordinateSystem") != "level0-pixel" or ref.get("unit") != "pixel":
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "SlideSpatialReference must use coordinateSystem 'level0-pixel' and unit 'pixel'.",
            )
        mpp = ref.get("micronsPerPixelXY")
        if mpp is not None:
            if (
                not isinstance(mpp, (list, tuple))
                or len(mpp) != 2
                or not all(_is_finite_number(v) and float(v) > 0 for v in mpp)
            ):
                raise GeometryValidationError(
                    "INVALID_ARGUMENT",
                    "SlideSpatialReference micronsPerPixelXY must be two positive finite numbers.",
                )
        return dict(ref)

    if kind == "image-pixel":
        image_id = ref.get("imageId")
        if not isinstance(image_id, str) or not image_id:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "ImagePixelSpatialReference requires a non-empty imageId.",
            )
        if ref.get("coordinateSystem") != "pixel" or ref.get("unit") != "pixel":
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "ImagePixelSpatialReference must use coordinateSystem 'pixel' and unit 'pixel'.",
            )
        return dict(ref)

    raise GeometryValidationError(
        "INVALID_ARGUMENT",
        f"Unsupported spatial reference kind: {kind!r}.",
    )


def validate_dimensions_xyz(dims: Any, label: str = "dimensionsXYZ") -> tuple[int, int, int]:
    if not isinstance(dims, (list, tuple)) or len(dims) != 3:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"{label} must be a 3-element tuple of positive integers.",
        )
    out: list[int] = []
    for axis, value in enumerate(dims):
        if not _is_real_int(value) or value < 1:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                f"{label}[{axis}] must be a positive integer.",
                details={"field": f"{label}[{axis}]"},
            )
        out.append(int(value))
    return (out[0], out[1], out[2])


def validate_regular_grid(grid: Any) -> dict[str, Any]:
    check_schema_version(grid, SCHEMA_VERSION)
    spatial = validate_spatial_reference(grid.get("spatial"))
    if spatial["kind"] != "patient":
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "RegularGrid requires a patient LPS mm spatial reference.",
            details={"field": "spatial.kind"},
        )

    dims = validate_dimensions_xyz(grid.get("dimensionsXYZ"))
    mat = validate_affine_4x4(grid.get("voxelToWorld"), "voxelToWorld")

    storage_order = grid.get("storageOrder")
    if storage_order != "x-fastest":
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "RegularGrid storageOrder must be 'x-fastest'.",
            details={"field": "storageOrder"},
        )

    dtype = grid.get("dtype")
    if dtype not in DTYPE_SPECS:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"RegularGrid dtype must be one of {sorted(DTYPE_SPECS.keys())}.",
            details={"field": "dtype"},
        )

    voxel_conv = grid.get("voxelConvention")
    if voxel_conv is not None and voxel_conv != "zero-based-voxel-center":
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "RegularGrid voxelConvention must be 'zero-based-voxel-center'.",
            details={"field": "voxelConvention"},
        )

    # Preserve forward-compatible additive unknown v1 fields while normalizing canonical fields.
    normalized = dict(grid)
    normalized["schemaVersion"] = SCHEMA_VERSION
    normalized["spatial"] = spatial
    normalized["dimensionsXYZ"] = list(dims)
    normalized["voxelToWorld"] = [_norm_zero(float(v)) for v in mat.reshape(16)]
    normalized["voxelConvention"] = voxel_conv or "zero-based-voxel-center"
    normalized["storageOrder"] = storage_order
    normalized["dtype"] = dtype
    return normalized


def describe_volume_array(
    grid: dict[str, Any],
    *,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES,
) -> dict[str, Any]:
    valid = validate_regular_grid(grid)
    nx, ny, nz = valid["dimensionsXYZ"]
    dtype = valid["dtype"]
    _, bytes_per_voxel = DTYPE_SPECS[dtype]
    byte_length = nx * ny * nz * bytes_per_voxel

    if byte_length <= 0 or byte_length > max_allocation_bytes:
        raise GeometryValidationError(
            "LIMIT_EXCEEDED",
            f"Requested volume buffer ({byte_length} bytes) exceeds pre-allocation limit ({max_allocation_bytes} bytes).",
            details={
                "dimensionsXYZ": [nx, ny, nz],
                "dtype": dtype,
                "requestedBytes": byte_length,
                "maxAllocationBytes": max_allocation_bytes,
            },
            suggestions=[
                "Validate dimensionsXYZ or crop to a smaller ROI subgrid before allocating in memory."
            ],
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "memoryOrder": "zyx",
        "storageOrder": "x-fastest",
        "endianness": "little",
        "shapeZYX": [nz, ny, nx],
        "dtype": dtype,
        "byteLength": byte_length,
    }


def invert_affine_4x4(mat: np.ndarray) -> np.ndarray:
    linear = mat[:3, :3]
    det = float(np.linalg.det(linear))
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "Affine 4x4 matrix is singular and cannot be inverted.",
        )
    inv_linear = np.linalg.inv(linear)
    inv_t = -inv_linear @ mat[:3, 3]
    inv = np.eye(4, dtype=np.float64)
    inv[:3, :3] = inv_linear
    inv[:3, 3] = inv_t
    return inv


def apply_affine_4x4(mat: np.ndarray, point: list[float]) -> list[float]:
    vec = np.array([point[0], point[1], point[2], 1.0], dtype=np.float64)
    res = mat @ vec
    return [_norm_zero(float(res[0])), _norm_zero(float(res[1])), _norm_zero(float(res[2]))]


def voxel_to_world_lps(grid: dict[str, Any], index_xyz: list[float]) -> list[float]:
    valid = validate_regular_grid(grid)
    mat = np.asarray(valid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    return apply_affine_4x4(mat, _vec3(index_xyz, "indexXYZ"))


def world_lps_to_voxel(grid: dict[str, Any], point_lps: list[float]) -> list[float]:
    valid = validate_regular_grid(grid)
    mat = np.asarray(valid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    inv = invert_affine_4x4(mat)
    return apply_affine_4x4(inv, _vec3(point_lps, "pointLPS"))


def ras_to_lps(point_ras: list[float]) -> list[float]:
    r, a, s = _vec3(point_ras, "pointRAS")
    return [_norm_zero(-r), _norm_zero(-a), _norm_zero(s)]


def lps_to_ras(point_lps: list[float]) -> list[float]:
    l_val, p_val, s_val = _vec3(point_lps, "pointLPS")
    return [_norm_zero(-l_val), _norm_zero(-p_val), _norm_zero(s_val)]


def euclidean_distance_3d(a: list[float], b: list[float]) -> float:
    return float(math.dist(a, b))


def compose_transform_chain(transforms_in_application_order: list[Any]) -> np.ndarray:
    acc = np.eye(4, dtype=np.float64)
    for idx, raw in enumerate(transforms_in_application_order):
        mat = validate_affine_4x4(raw, f"transforms[{idx}]")
        acc = mat @ acc
    return acc


def transform_ras_points_to_world_lps(
    name: str,
    points_ras: list[Any],
    transforms_in_application_order: list[Any],
) -> dict[str, Any]:
    if not isinstance(points_ras, list) or len(points_ras) < 2 or len(points_ras) > 128:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "pointsRAS must contain between 2 and 128 3D coordinates.",
        )
    if (
        not isinstance(transforms_in_application_order, list)
        or len(transforms_in_application_order) < 1
        or len(transforms_in_application_order) > 32
    ):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "transformsRAS must contain between 1 and 32 invertible 4x4 affine matrices.",
        )
    composite = compose_transform_chain(transforms_in_application_order)
    transformed_ras = [apply_affine_4x4(composite, _vec3(pt, "pointRAS")) for pt in points_ras]
    world_lps = [ras_to_lps(pt) for pt in transformed_ras]
    pairwise_distance_mm = euclidean_distance_3d(world_lps[0], world_lps[1])
    return {
        "name": name,
        "transformedRAS": transformed_ras,
        "worldLPS": world_lps,
        "pairwiseDistanceMm": pairwise_distance_mm,
    }


def create_subgrid(
    grid: dict[str, Any],
    offset_xyz: list[int],
    sub_dimensions_xyz: list[int],
) -> dict[str, Any]:
    valid = validate_regular_grid(grid)
    if not isinstance(offset_xyz, (list, tuple)) or len(offset_xyz) != 3:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "Subgrid offsetXYZ must be a 3-element tuple of non-negative integers.",
        )
    sub_dims = validate_dimensions_xyz(sub_dimensions_xyz, "subgrid.dimensionsXYZ")
    parent_dims = valid["dimensionsXYZ"]

    offsets: list[int] = []
    for axis in range(3):
        off = offset_xyz[axis]
        if not _is_real_int(off) or off < 0:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                f"Subgrid offsetXYZ[{axis}] must be a non-negative integer.",
            )
        if off + sub_dims[axis] > parent_dims[axis]:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                f"Subgrid exceeds parent grid bounds on axis {axis} ({off} + {sub_dims[axis]} > {parent_dims[axis]}).",
            )
        offsets.append(int(off))

    sub_origin = voxel_to_world_lps(valid, [float(offsets[0]), float(offsets[1]), float(offsets[2])])
    sub_affine = list(valid["voxelToWorld"])
    sub_affine[3] = sub_origin[0]
    sub_affine[7] = sub_origin[1]
    sub_affine[11] = sub_origin[2]

    return {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": dict(valid["spatial"]),
        "dimensionsXYZ": list(sub_dims),
        "voxelToWorld": sub_affine,
        "voxelConvention": valid["voxelConvention"],
        "storageOrder": valid["storageOrder"],
        "dtype": valid["dtype"],
    }


def compare_grids(
    grid_a: dict[str, Any],
    grid_b: dict[str, Any],
    tolerance_mm: float = DEFAULT_GEOMETRY_TOLERANCE_MM,
) -> dict[str, Any]:
    a = validate_regular_grid(grid_a)
    b = validate_regular_grid(grid_b)

    differences: list[str] = []
    same_frame_id = a["spatial"]["frameId"] == b["spatial"]["frameId"]
    uid_a = a["spatial"].get("dicomFrameOfReferenceUID")
    uid_b = b["spatial"].get("dicomFrameOfReferenceUID")
    same_uid = uid_a is None or uid_b is None or uid_a == uid_b
    same_frame = same_frame_id and same_uid

    if not same_frame_id:
        differences.append(
            f"frameId differs ({a['spatial']['frameId']} vs {b['spatial']['frameId']})"
        )
    if not same_uid:
        differences.append("dicomFrameOfReferenceUID differs")

    same_dims = a["dimensionsXYZ"] == b["dimensionsXYZ"]
    if not same_dims:
        differences.append(
            f"dimensionsXYZ differs ({'x'.join(map(str, a['dimensionsXYZ']))} vs {'x'.join(map(str, b['dimensionsXYZ']))})"
        )

    same_dtype = a["dtype"] == b["dtype"]
    if not same_dtype:
        differences.append(f"dtype differs ({a['dtype']} vs {b['dtype']})")

    mat_a = np.asarray(a["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    mat_b = np.asarray(b["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    max_entry_diff = float(np.max(np.abs(mat_a - mat_b)))

    max_cx = min(a["dimensionsXYZ"][0], b["dimensionsXYZ"][0]) - 1
    max_cy = min(a["dimensionsXYZ"][1], b["dimensionsXYZ"][1]) - 1
    max_cz = min(a["dimensionsXYZ"][2], b["dimensionsXYZ"][2]) - 1
    max_corner_diff = 0.0
    for cx in (0, max_cx):
        for cy in (0, max_cy):
            for cz in (0, max_cz):
                pt_a = apply_affine_4x4(mat_a, [float(cx), float(cy), float(cz)])
                pt_b = apply_affine_4x4(mat_b, [float(cx), float(cy), float(cz)])
                max_corner_diff = max(max_corner_diff, euclidean_distance_3d(pt_a, pt_b))

    max_affine_diff = max(max_entry_diff, max_corner_diff)
    if max_affine_diff > tolerance_mm:
        differences.append(
            f"voxelToWorld differs (max delta {max_affine_diff:.3e} mm > tolerance {tolerance_mm} mm)"
        )

    if not same_frame:
        relation = "different-frame"
    elif not differences:
        relation = "same-grid"
    else:
        relation = "same-frame-different-grid"

    return {
        "relation": relation,
        "sameFrame": same_frame,
        "sameDimensions": same_dims,
        "sameDtype": same_dtype,
        "maxAffineDiffMm": max_affine_diff,
        "differences": differences,
    }


def flat_offset_zyx(grid: dict[str, Any], index_xyz: tuple[int, int, int]) -> int:
    nx, ny, nz = grid["dimensionsXYZ"]
    x, y, z = index_xyz
    if x < 0 or x >= nx or y < 0 or y >= ny or z < 0 or z >= nz:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            f"Voxel index [{x}, {y}, {z}] is out of bounds for dimensionsXYZ [{nx}, {ny}, {nz}].",
        )
    return x + nx * (y + ny * z)


def generate_anisotropic_phantom_array(
    grid: dict[str, Any],
    *,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES,
    source_offset_xyz: tuple[int, int, int] = (0, 0, 0),
) -> tuple[dict[str, Any], np.ndarray]:
    # Pre-allocation validation & memory cap BEFORE allocating NumPy buffer.
    descriptor = describe_volume_array(grid, max_allocation_bytes=max_allocation_bytes)
    nz, ny, nx = descriptor["shapeZYX"]
    dtype_name = descriptor["dtype"]
    np_dtype, _ = DTYPE_SPECS[dtype_name]
    ox, oy, oz = source_offset_xyz

    z_idx = np.arange(nz, dtype=np.int64)[:, None, None] + oz
    y_idx = np.arange(ny, dtype=np.int64)[None, :, None] + oy
    x_idx = np.arange(nx, dtype=np.int64)[None, None, :] + ox

    if dtype_name == "int16":
        raw = -1000 + 3 * x_idx + 53 * y_idx + 733 * z_idx
        arr = (((raw + 32768) % 65536) - 32768).astype(np.int16, copy=False)
    elif dtype_name == "uint16":
        raw = 3 * x_idx + 53 * y_idx + 733 * z_idx
        arr = (raw % 65536).astype(np.uint16, copy=False)
    elif dtype_name == "uint8":
        raw = 7 + 3 * x_idx + 19 * y_idx + 47 * z_idx
        arr = (raw % 256).astype(np.uint8, copy=False)
    else:
        raw = -1000 + 3 * x_idx + 53 * y_idx + 733 * z_idx
        arr = raw.astype(np.float32, copy=False)

    arr = np.ascontiguousarray(arr, dtype=np_dtype)
    return descriptor, arr


def compute_solid_block_volume(
    dimensions_xyz: list[int],
    spacing_mm: list[float],
    *,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES,
) -> dict[str, Any]:
    nx, ny, nz = validate_dimensions_xyz(dimensions_xyz, "solidBlock.dimensionsXYZ")
    if not isinstance(spacing_mm, (list, tuple)) or len(spacing_mm) != 3:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "solidBlock.spacingMm must be three positive finite numbers.",
        )
    sp: list[float] = []
    for axis, value in enumerate(spacing_mm):
        if not _is_finite_number(value) or float(value) <= 0.0:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                f"solidBlock.spacingMm[{axis}] must be a positive finite number.",
            )
        sp.append(float(value))

    # Solid block SimpleITK verification allocates a uint8 mask (1 byte/voxel);
    # enforce pre-allocation ceiling BEFORE any computation or allocation.
    voxel_count = nx * ny * nz
    if voxel_count <= 0 or voxel_count > max_allocation_bytes:
        raise GeometryValidationError(
            "LIMIT_EXCEEDED",
            f"Requested solid block ({voxel_count} uint8 bytes) exceeds pre-allocation limit ({max_allocation_bytes} bytes).",
            details={
                "dimensionsXYZ": [nx, ny, nz],
                "dtype": "uint8",
                "requestedBytes": voxel_count,
                "maxAllocationBytes": max_allocation_bytes,
            },
            suggestions=[
                "Reduce solidBlock.dimensionsXYZ so the uint8 verification mask stays within the pre-allocation memory budget."
            ],
        )

    voxel_vol = sp[0] * sp[1] * sp[2]
    vol_mm3 = voxel_count * voxel_vol
    vol_ml = vol_mm3 / 1000.0
    if not (math.isfinite(voxel_vol) and math.isfinite(vol_mm3) and math.isfinite(vol_ml)):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "Solid block volume calculation overflowed finite floating-point range.",
        )

    return {
        "voxelCount": voxel_count,
        "voxelVolumeMm3": voxel_vol,
        "volumeMm3": vol_mm3,
        "volumeMl": vol_ml,
    }


def _is_in_bounds_int_index(
    index_xyz: list[float],
    dims_xyz: list[int],
) -> tuple[int, int, int] | None:
    if all(float(v).is_integer() for v in index_xyz):
        ix, iy, iz = int(index_xyz[0]), int(index_xyz[1]), int(index_xyz[2])
        if 0 <= ix < dims_xyz[0] and 0 <= iy < dims_xyz[1] and 0 <= iz < dims_xyz[2]:
            return (ix, iy, iz)
    return None


def _decompose_orthogonal_affine(
    mat: np.ndarray,
) -> tuple[bool, tuple[float, float, float] | None, tuple[float, float, float] | None, tuple[float, ...] | None, str | None]:
    linear = mat[:3, :3]
    c0, c1, c2 = linear[:, 0], linear[:, 1], linear[:, 2]
    sx = float(np.linalg.norm(c0))
    sy = float(np.linalg.norm(c1))
    sz = float(np.linalg.norm(c2))
    if sx <= AFFINE_SINGULARITY_EPSILON or sy <= AFFINE_SINGULARITY_EPSILON or sz <= AFFINE_SINGULARITY_EPSILON:
        return False, None, None, None, "Degenerate axis spacing."

    direction = np.column_stack([c0 / sx, c1 / sy, c2 / sz])
    ortho_err = float(np.max(np.abs(direction.T @ direction - np.eye(3))))
    if ortho_err > ORTHOGONALITY_EPSILON:
        return (
            False,
            None,
            None,
            None,
            f"Affine linear block is sheared (orthogonality error {ortho_err:.3e}); SimpleITK Image requires orthonormal direction cosines.",
        )

    origin = (_norm_zero(float(mat[0, 3])), _norm_zero(float(mat[1, 3])), _norm_zero(float(mat[2, 3])))
    spacing = (sx, sy, sz)
    direction_tuple = tuple(_norm_zero(float(v)) for v in direction.reshape(9))
    return True, origin, spacing, direction_tuple, None


def _evaluate_sitk_points(
    sitk_img: Any,
    dims_xyz: list[int],
    dtype: str,
    indices_xyz: list[list[float]],
    affine_points: list[dict[str, Any]],
    has_array: bool,
) -> tuple[list[dict[str, Any]], float]:
    max_discrepancy = 0.0
    evaluated: list[dict[str, Any]] = []
    for idx_xyz, aff_pt in zip(indices_xyz, affine_points):
        world_t = sitk_img.TransformContinuousIndexToPhysicalPoint(
            (float(idx_xyz[0]), float(idx_xyz[1]), float(idx_xyz[2]))
        )
        world = [_norm_zero(float(v)) for v in world_t]
        rt_idx_t = sitk_img.TransformPhysicalPointToContinuousIndex(world_t)
        rt_idx = [_norm_zero(float(v)) for v in rt_idx_t]
        world_rt_t = sitk_img.TransformContinuousIndexToPhysicalPoint(rt_idx_t)
        rt_err = euclidean_distance_3d(world, [float(v) for v in world_rt_t])
        max_discrepancy = max(
            max_discrepancy,
            euclidean_distance_3d(world, aff_pt["worldLPS"]),
        )

        pixel_value: int | float | None = None
        int_idx = _is_in_bounds_int_index(idx_xyz, dims_xyz)
        if int_idx is not None and has_array:
            raw_px = sitk_img.GetPixel(int_idx[0], int_idx[1], int_idx[2])
            pixel_value = float(raw_px) if dtype == "float32" else int(raw_px)

        evaluated.append(
            {
                "indexXYZ": idx_xyz,
                "worldLPS": world,
                "roundtripIndexXYZ": rt_idx,
                "roundtripErrorMm": rt_err,
                "pixelValue": pixel_value,
            }
        )
    return evaluated, max_discrepancy


def _run_simpleitk_verification(
    grid: dict[str, Any],
    indices_xyz: list[list[float]],
    affine_points: list[dict[str, Any]],
    parent_arr: np.ndarray | None,
    subgrid_info: tuple[dict[str, Any], list[list[float]], list[dict[str, Any]], np.ndarray | None] | None,
    solid_block: dict[str, Any] | None,
    *,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES,
) -> dict[str, Any]:
    mat = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    ok, origin, spacing, direction, reason = _decompose_orthogonal_affine(mat)
    if not ok or origin is None or spacing is None or direction is None:
        return {
            "applicable": False,
            "reason": reason or "Affine is not orthogonal.",
        }

    # Lazy import SimpleITK only when geometry probe actually executes.
    import SimpleITK as sitk

    nx, ny, nz = grid["dimensionsXYZ"]
    sitk_img = (
        sitk.GetImageFromArray(parent_arr)
        if parent_arr is not None
        else sitk.Image(nx, ny, nz, sitk.sitkUInt8)
    )
    sitk_img.SetOrigin(origin)
    sitk_img.SetSpacing(spacing)
    sitk_img.SetDirection(direction)

    size_xyz = [int(v) for v in sitk_img.GetSize()]
    if size_xyz != [nx, ny, nz]:
        raise GeometryValidationError(
            "INTERNAL_ERROR",
            f"SimpleITK size {size_xyz} disagreed with RegularGrid dimensionsXYZ {[nx, ny, nz]}.",
        )

    sitk_points, max_discrepancy = _evaluate_sitk_points(
        sitk_img, [nx, ny, nz], grid["dtype"], indices_xyz, affine_points, parent_arr is not None
    )

    sitk_subgrid_points: list[dict[str, Any]] | None = None
    if subgrid_info is not None:
        sub_grid, sub_indices, sub_aff_pts, sub_arr = subgrid_info
        sub_mat = np.asarray(sub_grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
        sub_ok, sub_origin, sub_spacing, sub_dir, _ = _decompose_orthogonal_affine(sub_mat)
        if sub_ok and sub_origin is not None and sub_spacing is not None and sub_dir is not None:
            snx, sny, snz = sub_grid["dimensionsXYZ"]
            sub_img = (
                sitk.GetImageFromArray(sub_arr)
                if sub_arr is not None
                else sitk.Image(snx, sny, snz, sitk.sitkUInt8)
            )
            sub_img.SetOrigin(sub_origin)
            sub_img.SetSpacing(sub_spacing)
            sub_img.SetDirection(sub_dir)
            sitk_subgrid_points, sub_max_disc = _evaluate_sitk_points(
                sub_img, [snx, sny, snz], sub_grid["dtype"], sub_indices, sub_aff_pts, sub_arr is not None
            )
            max_discrepancy = max(max_discrepancy, sub_max_disc)

    result: dict[str, Any] = {
        "applicable": True,
        "sizeXYZ": size_xyz,
        "originLPS": list(origin),
        "spacingMm": list(spacing),
        "direction": list(direction),
        "points": sitk_points,
        "maxDiscrepancyVsAffineMm": max_discrepancy,
    }
    if sitk_subgrid_points is not None:
        result["subgridPoints"] = sitk_subgrid_points

    if solid_block is not None:
        compute_solid_block_volume(
            solid_block.get("dimensionsXYZ"),
            solid_block.get("spacingMm"),
            max_allocation_bytes=max_allocation_bytes,
        )
        bnx, bny, bnz = validate_dimensions_xyz(
            solid_block["dimensionsXYZ"], "solidBlock.dimensionsXYZ"
        )
        bsp = solid_block["spacingMm"]
        block_arr = np.ones((bnz, bny, bnx), dtype=np.uint8)
        block_img = sitk.GetImageFromArray(block_arr)
        block_img.SetSpacing((float(bsp[0]), float(bsp[1]), float(bsp[2])))
        stats = sitk.LabelShapeStatisticsImageFilter()
        stats.Execute(block_img)
        result["solidBlockVoxelCount"] = int(stats.GetNumberOfPixels(1))
        result["solidBlockVolumeMm3"] = float(stats.GetPhysicalSize(1))

    return result


def _probe_points_numpy(
    grid: dict[str, Any],
    indices_xyz: list[list[float]],
    arr_zyx: np.ndarray | None,
) -> list[dict[str, Any]]:
    mat = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    inv = invert_affine_4x4(mat)
    dims = grid["dimensionsXYZ"]
    dtype = grid["dtype"]

    results: list[dict[str, Any]] = []
    for idx_xyz in indices_xyz:
        world = apply_affine_4x4(mat, idx_xyz)
        rt_idx = apply_affine_4x4(inv, world)
        world_rt = apply_affine_4x4(mat, rt_idx)
        rt_err = euclidean_distance_3d(world, world_rt)

        int_idx = _is_in_bounds_int_index(idx_xyz, dims)
        if int_idx is not None:
            ix, iy, iz = int_idx
            offset = flat_offset_zyx(grid, int_idx)
            phantom_value: int | float | None = None
            if arr_zyx is not None:
                val_zyx = arr_zyx[iz, iy, ix]
                val_flat = arr_zyx.ravel()[offset]
                if val_zyx != val_flat:
                    raise GeometryValidationError(
                        "INTERNAL_ERROR",
                        "ZYX array indexing disagreed with X-fastest flat offset.",
                    )
                phantom_value = float(val_zyx) if dtype == "float32" else int(val_zyx)
            results.append(
                {
                    "indexXYZ": idx_xyz,
                    "worldLPS": world,
                    "roundtripIndexXYZ": rt_idx,
                    "roundtripErrorMm": rt_err,
                    "flatOffsetZYX": offset,
                    "phantomValue": phantom_value,
                }
            )
        else:
            results.append(
                {
                    "indexXYZ": idx_xyz,
                    "worldLPS": world,
                    "roundtripIndexXYZ": rt_idx,
                    "roundtripErrorMm": rt_err,
                    "flatOffsetZYX": None,
                    "phantomValue": None,
                }
            )
    return results


def run_geometry_probe(
    request: Any,
    *,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES,
) -> dict[str, Any]:
    check_schema_version(request, SCHEMA_VERSION)

    grid = validate_regular_grid(request.get("grid"))
    raw_indices = request.get("voxelIndicesXYZ")
    if not isinstance(raw_indices, list) or len(raw_indices) == 0 or len(raw_indices) > 1024:
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "voxelIndicesXYZ must be a non-empty list of 1..1024 3D coordinates.",
        )
    indices_xyz = [_vec3(pt, f"voxelIndicesXYZ[{i}]") for i, pt in enumerate(raw_indices)]
    raw_sample = request.get("samplePhantom", True)
    if not isinstance(raw_sample, bool):
        raise GeometryValidationError(
            "INVALID_ARGUMENT",
            "samplePhantom must be a boolean.",
            details={"field": "samplePhantom"},
        )
    sample_phantom = raw_sample

    # Pre-allocation validation of ALL request sections, bounds, and memory caps
    # BEFORE any NumPy or SimpleITK buffer is allocated.
    array_descriptor = describe_volume_array(grid, max_allocation_bytes=max_allocation_bytes)
    mat = np.asarray(grid["voxelToWorld"], dtype=np.float64).reshape((4, 4))
    voxel_volume_mm3 = abs(float(np.linalg.det(mat[:3, :3])))

    validated_subgrid: tuple[dict[str, Any], dict[str, Any], list[list[float]], tuple[int, int, int]] | None = None
    raw_sub = request.get("subgrid")
    if raw_sub is not None:
        if not isinstance(raw_sub, dict):
            raise GeometryValidationError("INVALID_ARGUMENT", "subgrid must be an object.")
        sub_grid = create_subgrid(grid, raw_sub.get("offsetXYZ"), raw_sub.get("dimensionsXYZ"))
        sub_desc = describe_volume_array(sub_grid, max_allocation_bytes=max_allocation_bytes)

        raw_sub_indices = request.get("subgridVoxelIndicesXYZ")
        if raw_sub_indices is None or len(raw_sub_indices) == 0:
            sub_indices = [[0.0, 0.0, 0.0]]
        else:
            if not isinstance(raw_sub_indices, list) or len(raw_sub_indices) > 1024:
                raise GeometryValidationError(
                    "INVALID_ARGUMENT",
                    "subgridVoxelIndicesXYZ must be a list of at most 1024 3D coordinates.",
                )
            sub_indices = [
                _vec3(pt, f"subgridVoxelIndicesXYZ[{i}]")
                for i, pt in enumerate(raw_sub_indices)
            ]
        offsets = (
            int(raw_sub["offsetXYZ"][0]),
            int(raw_sub["offsetXYZ"][1]),
            int(raw_sub["offsetXYZ"][2]),
        )
        validated_subgrid = (sub_grid, sub_desc, sub_indices, offsets)

    grid_comparison: dict[str, Any] | None = None
    if request.get("compareGrid") is not None:
        grid_comparison = compare_grids(grid, request["compareGrid"])

    spatial_ref_checks: list[dict[str, Any]] | None = None
    raw_refs = request.get("spatialReferences")
    if raw_refs is not None:
        if not isinstance(raw_refs, list) or len(raw_refs) > 32:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "spatialReferences must be a list of at most 32 entries.",
            )
        spatial_ref_checks = []
        for raw_ref in raw_refs:
            valid_ref = validate_spatial_reference(raw_ref)
            spatial_ref_checks.append(
                {
                    "kind": valid_ref["kind"],
                    "isPatientLPS": valid_ref["kind"] == "patient",
                    "coordinateSystem": valid_ref["coordinateSystem"],
                    "unit": valid_ref["unit"],
                }
            )

    landmark_results: list[dict[str, Any]] | None = None
    raw_landmarks = request.get("landmarkCases")
    if raw_landmarks is not None:
        if not isinstance(raw_landmarks, list) or len(raw_landmarks) > 16:
            raise GeometryValidationError(
                "INVALID_ARGUMENT",
                "landmarkCases must be a list of at most 16 entries.",
            )
        landmark_results = []
        for item in raw_landmarks:
            if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"]:
                raise GeometryValidationError("INVALID_ARGUMENT", "Each landmark case requires a non-empty name.")
            landmark_results.append(
                transform_ras_points_to_world_lps(
                    item["name"],
                    item.get("pointsRAS"),
                    item.get("transformsRAS"),
                )
            )

    solid_block_result: dict[str, Any] | None = None
    raw_block = request.get("solidBlock")
    if raw_block is not None:
        if not isinstance(raw_block, dict):
            raise GeometryValidationError("INVALID_ARGUMENT", "solidBlock must be an object.")
        solid_block_result = compute_solid_block_volume(
            raw_block.get("dimensionsXYZ"),
            raw_block.get("spacingMm"),
            max_allocation_bytes=max_allocation_bytes,
        )

    # All validations & pre-allocation caps passed; now allocate buffers.
    parent_arr: np.ndarray | None = None
    if sample_phantom:
        _, parent_arr = generate_anisotropic_phantom_array(
            grid, max_allocation_bytes=max_allocation_bytes
        )

    points = _probe_points_numpy(grid, indices_xyz, parent_arr)

    subgrid_payload: dict[str, Any] | None = None
    subgrid_for_sitk: tuple[dict[str, Any], list[list[float]], list[dict[str, Any]], np.ndarray | None] | None = None
    if validated_subgrid is not None:
        sub_grid, sub_desc, sub_indices, (ox, oy, oz) = validated_subgrid
        sub_arr: np.ndarray | None = None
        if sample_phantom:
            snx, sny, snz = sub_grid["dimensionsXYZ"]
            assert parent_arr is not None
            # Slice parent ZYX buffer directly so subgrid pixels provably match parent voxels.
            sub_arr = np.ascontiguousarray(parent_arr[oz : oz + snz, oy : oy + sny, ox : ox + snx])

        sub_points = _probe_points_numpy(sub_grid, sub_indices, sub_arr)
        subgrid_payload = {
            "grid": sub_grid,
            "arrayDescriptor": sub_desc,
            "points": sub_points,
        }
        subgrid_for_sitk = (sub_grid, sub_indices, sub_points, sub_arr)

    simpleitk_result = _run_simpleitk_verification(
        grid,
        indices_xyz,
        points,
        parent_arr,
        subgrid_for_sitk,
        raw_block,
        max_allocation_bytes=max_allocation_bytes,
    )

    out: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "runtime": "python",
        "voxelVolumeMm3": voxel_volume_mm3,
        "arrayDescriptor": array_descriptor,
        "points": points,
        "simpleItk": simpleitk_result,
    }
    if subgrid_payload is not None:
        out["subgrid"] = subgrid_payload
    if grid_comparison is not None:
        out["gridComparison"] = grid_comparison
    if spatial_ref_checks is not None:
        out["spatialReferenceChecks"] = spatial_ref_checks
    if landmark_results is not None:
        out["landmarkResults"] = landmark_results
    if solid_block_result is not None:
        out["solidBlockResult"] = solid_block_result

    return out
