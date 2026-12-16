from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

from .exceptions import PermissionDeniedError, ValidationError

SCHEMA_VERSION: int = 1
SERVICE_PROTOCOL_VERSION: int = 1

AFFINE_SINGULARITY_EPSILON: float = 1e-12
AFFINE_BOTTOM_ROW_EPSILON: float = 1e-12
DEFAULT_MAX_ALLOCATION_BYTES: int = 2 * 1024 * 1024 * 1024  # 2 GiB safety guard

ERROR_CODES: frozenset[str] = frozenset(
    {
        "INVALID_ARGUMENT",
        "SPATIAL_MISMATCH",
        "UNSUPPORTED_FORMAT",
        "CORRUPT_ASSET",
        "UNSUPPORTED_OPERATION",
        "UNSUPPORTED_SCHEMA_VERSION",
        "RESOURCE_NOT_FOUND",
        "REVISION_CONFLICT",
        "STALE_OBSERVATION",
        "UNAUTHORIZED",
        "PERMISSION_DENIED",
        "LIMIT_EXCEEDED",
        "IDEMPOTENCY_CONFLICT",
        "SERVICE_PROTOCOL_INCOMPATIBLE",
        "SERVICE_UNREACHABLE",
        "SERVICE_LOCK_CONFLICT",
        "WORKER_FAILED",
        "WORKER_UNAVAILABLE",
        "WORKER_PROTOCOL_MISMATCH",
        "UI_SESSION_UNAVAILABLE",
        "CANCELLED",
        "INTERNAL_ERROR",
    }
)

TERMINAL_JOB_STATUSES: frozenset[str] = frozenset({"succeeded", "failed", "cancelled"})

DTYPE_BYTE_SIZES: dict[str, int] = {
    "int16": 2,
    "uint16": 2,
    "float32": 4,
    "uint8": 1,
}

LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})


@dataclass(frozen=True, slots=True)
class ArtifactRef:
    """Immutable pinned reference to a specific artifact revision (`id@revision`)."""

    id: str
    revision: int

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not self.id.strip():
            raise ValidationError(
                "ArtifactRef.id must be a non-empty string.",
                code="INVALID_ARGUMENT",
                details={"field": "id"},
            )
        if isinstance(self.revision, bool) or not isinstance(self.revision, int) or self.revision < 1:
            raise ValidationError(
                "ArtifactRef.revision must be a positive integer.",
                code="INVALID_ARGUMENT",
                details={"field": "revision"},
            )

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "revision": self.revision}

    def __str__(self) -> str:
        return f"{self.id}@{self.revision}"

    @classmethod
    def parse(cls, value: ArtifactRef | Mapping[str, Any] | str) -> ArtifactRef:
        if isinstance(value, ArtifactRef):
            return value
        if isinstance(value, Mapping):
            return cls(id=str(value.get("id", "")).strip(), revision=value.get("revision"))  # type: ignore[arg-type]
        if isinstance(value, str):
            raw = value.strip()
            at_idx = raw.rfind("@")
            if at_idx <= 0 or at_idx == len(raw) - 1:
                raise ValidationError(
                    'Pinned artifact reference must use "<artifactId>@<revision>" syntax (e.g. vol-001@1).',
                    code="INVALID_ARGUMENT",
                    details={"field": "artifactRef"},
                )
            artifact_id = raw[:at_idx].strip()
            rev_raw = raw[at_idx + 1 :].strip()
            try:
                rev = int(rev_raw)
            except ValueError as exc:
                raise ValidationError(
                    'Pinned artifact reference revision must be a positive integer ("<artifactId>@<revision>").',
                    code="INVALID_ARGUMENT",
                    details={"field": "artifactRef"},
                ) from exc
            return cls(id=artifact_id, revision=rev)
        raise ValidationError(
            "Artifact reference must be an ArtifactRef, mapping {'id', 'revision'}, or '<id>@<rev>' string.",
            code="INVALID_ARGUMENT",
            details={"field": "artifactRef"},
        )


@dataclass(frozen=True, slots=True)
class AssetReadResult:
    """Binary payload and HTTP metadata returned from GET /v1/assets/:assetId."""

    asset_id: str
    workspace_id: str
    project_id: str | None
    status: int
    media_type: str
    byte_length: int
    data: bytes
    sha256: str | None
    computed_sha256: str
    sha256_verified: bool | None
    cache_status: str | None
    content_range: str | None
    accept_ranges: str | None


@dataclass(frozen=True, slots=True)
class ServiceDiscovery:
    """Validated local Core service discovery record (.service/discovery.json)."""

    schema_version: int
    protocol_version: int
    service_id: str
    pid: int | None
    host: str
    port: int
    workspace_id: str | None
    mode: str | None
    base_url: str
    started_at: str | None = None
    heartbeat_at: str | None = None
    health: dict[str, Any] | None = None


def format_loopback_base_url(host: str, port: int) -> str:
    if host not in LOOPBACK_HOSTS:
        raise PermissionDeniedError(
            'Core service host must be a loopback address ("127.0.0.1", "localhost", or "::1").',
            code="PERMISSION_DENIED",
            http_status=403,
            details={"host": host},
        )
    if isinstance(port, bool) or not isinstance(port, int) or port < 1 or port > 65535:
        raise ValidationError(
            "Core service port must be an integer between 1 and 65535.",
            code="INVALID_ARGUMENT",
            details={"port": port},
        )
    host_part = "[::1]" if host == "::1" else host
    return f"http://{host_part}:{port}"


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def linear_3x3_determinant(matrix: Sequence[float]) -> float:
    """Compute det(M[0:3, 0:3]) for a row-major 4x4 affine matrix (16 numbers)."""
    a00, a01, a02 = matrix[0], matrix[1], matrix[2]
    a10, a11, a12 = matrix[4], matrix[5], matrix[6]
    a20, a21, a22 = matrix[8], matrix[9], matrix[10]
    return (
        a00 * (a11 * a22 - a12 * a21)
        - a01 * (a10 * a22 - a12 * a20)
        + a02 * (a10 * a21 - a11 * a20)
    )


def check_schema_version(
    payload: Any,
    *,
    supported_version: int = SCHEMA_VERSION,
) -> int:
    """
    Validate contract `schemaVersion` before full payload validation.

    Forward-compatibility contract (D02):
    - Accepts unknown additive fields on `schemaVersion == 1`.
    - Rejects breaking versions (`schemaVersion != supported_version`) with
      `ValidationError(code="UNSUPPORTED_SCHEMA_VERSION")` and migration guidance.
    """
    if not isinstance(payload, Mapping):
        raise ValidationError(
            "Versioned contract payload must be a JSON object.",
            code="INVALID_ARGUMENT",
            details={"expectedType": "object"},
            suggestions=[f"Provide a JSON object with schemaVersion: {supported_version}."],
        )

    version = payload.get("schemaVersion")
    if not _is_int(version):
        raise ValidationError(
            "Contract payload is missing a valid integer schemaVersion.",
            code="INVALID_ARGUMENT",
            details={"supportedSchemaVersion": supported_version},
            suggestions=[f"Set schemaVersion to {supported_version}."],
        )

    if version != supported_version:
        raise ValidationError(
            f"Unsupported schemaVersion {version}; this runtime supports schemaVersion {supported_version}.",
            code="UNSUPPORTED_SCHEMA_VERSION",
            details={
                "receivedSchemaVersion": version,
                "supportedSchemaVersion": supported_version,
            },
            suggestions=[
                f"Migrate the payload to schemaVersion {supported_version} or upgrade the client to a version supporting schemaVersion {version}."
            ],
        )

    return version


def validate_regular_grid(
    grid: Any,
    *,
    max_allocation_bytes: int = DEFAULT_MAX_ALLOCATION_BYTES,
) -> dict[str, Any]:
    """
    Validate a RegularGrid payload in pure Python (zero NumPy/SimpleITK/VTK).

    Preserves unknown additive fields on schemaVersion == 1 payloads, and raises
    structured `ValidationError` with exact Core error codes (`INVALID_ARGUMENT`,
    `UNSUPPORTED_SCHEMA_VERSION`, `LIMIT_EXCEEDED`).
    """
    check_schema_version(grid, supported_version=SCHEMA_VERSION)
    assert isinstance(grid, Mapping)

    spatial = grid.get("spatial")
    if not isinstance(spatial, Mapping):
        raise ValidationError(
            "RegularGrid.spatial must be a PatientSpatialReference object.",
            code="INVALID_ARGUMENT",
            details={"field": "spatial"},
        )
    if spatial.get("kind") != "patient":
        raise ValidationError(
            'RegularGrid.spatial.kind must be "patient".',
            code="INVALID_ARGUMENT",
            details={"field": "spatial.kind"},
        )
    frame_id = spatial.get("frameId")
    if not isinstance(frame_id, str) or not frame_id.strip():
        raise ValidationError(
            "RegularGrid.spatial.frameId must be a non-empty string.",
            code="INVALID_ARGUMENT",
            details={"field": "spatial.frameId"},
        )
    if spatial.get("coordinateSystem") != "LPS":
        raise ValidationError(
            'RegularGrid.spatial.coordinateSystem must be "LPS".',
            code="INVALID_ARGUMENT",
            details={"field": "spatial.coordinateSystem", "received": spatial.get("coordinateSystem")},
        )
    if spatial.get("unit") != "mm":
        raise ValidationError(
            'RegularGrid.spatial.unit must be "mm".',
            code="INVALID_ARGUMENT",
            details={"field": "spatial.unit", "received": spatial.get("unit")},
        )

    dims = grid.get("dimensionsXYZ")
    if not isinstance(dims, (list, tuple)) or len(dims) != 3:
        raise ValidationError(
            "RegularGrid.dimensionsXYZ must be a 3-element tuple of positive integers.",
            code="INVALID_ARGUMENT",
            details={"field": "dimensionsXYZ"},
        )
    for idx, dim in enumerate(dims):
        if not _is_int(dim) or dim < 1:
            raise ValidationError(
                f"RegularGrid.dimensionsXYZ[{idx}] must be a positive integer.",
                code="INVALID_ARGUMENT",
                details={"field": f"dimensionsXYZ[{idx}]", "received": dim},
            )

    storage_order = grid.get("storageOrder")
    if storage_order != "x-fastest":
        raise ValidationError(
            'RegularGrid.storageOrder must be "x-fastest".',
            code="INVALID_ARGUMENT",
            details={"field": "storageOrder", "received": storage_order},
        )

    dtype = grid.get("dtype")
    if not isinstance(dtype, str) or dtype not in DTYPE_BYTE_SIZES:
        raise ValidationError(
            f"Unsupported RegularGrid.dtype: {dtype!r}.",
            code="INVALID_ARGUMENT",
            details={"field": "dtype", "received": dtype},
        )

    voxel_to_world = grid.get("voxelToWorld")
    if not isinstance(voxel_to_world, (list, tuple)) or len(voxel_to_world) != 16:
        raise ValidationError(
            "RegularGrid.voxelToWorld must contain exactly 16 finite numbers.",
            code="INVALID_ARGUMENT",
            details={"field": "voxelToWorld"},
        )
    if not all(_is_finite_number(v) for v in voxel_to_world):
        raise ValidationError(
            "RegularGrid.voxelToWorld must contain only finite numbers.",
            code="INVALID_ARGUMENT",
            details={"field": "voxelToWorld"},
        )

    m = [float(v) for v in voxel_to_world]
    if (
        abs(m[12]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(m[13]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(m[14]) > AFFINE_BOTTOM_ROW_EPSILON
        or abs(m[15] - 1.0) > AFFINE_BOTTOM_ROW_EPSILON
    ):
        raise ValidationError(
            "Affine 4x4 matrix bottom row must be [0, 0, 0, 1].",
            code="INVALID_ARGUMENT",
            details={"field": "voxelToWorld", "bottomRow": m[12:16]},
        )

    det = linear_3x3_determinant(m)
    if not math.isfinite(det) or abs(det) <= AFFINE_SINGULARITY_EPSILON:
        raise ValidationError(
            "Affine 4x4 matrix 3x3 linear block must be invertible (|det| > 1e-12).",
            code="INVALID_ARGUMENT",
            details={"field": "voxelToWorld", "determinant": det},
        )

    estimated_bytes = int(dims[0]) * int(dims[1]) * int(dims[2]) * DTYPE_BYTE_SIZES[dtype]
    if estimated_bytes > max_allocation_bytes:
        raise ValidationError(
            f"RegularGrid allocation size ({estimated_bytes} bytes) exceeds safety limit ({max_allocation_bytes} bytes).",
            code="LIMIT_EXCEEDED",
            retryable=True,
            details={
                "estimatedBytes": estimated_bytes,
                "maxAllocationBytes": max_allocation_bytes,
            },
        )

    return dict(grid)


def _normalize_zero(value: float) -> float:
    return 0.0 if value == 0.0 else value


def pixel_to_world_lps(
    observation: Mapping[str, Any],
    u: float,
    v: float,
) -> tuple[float, float, float]:
    """
    Exact zero-based pixel-center forward projection matching `@medical-spatial/contracts`:
        worldLPS = originLPS + u * stepULPS + v * stepVLPS
    """
    if not _is_finite_number(u) or not _is_finite_number(v):
        raise ValidationError(
            "Pixel coordinates (u, v) must be finite numbers.",
            code="INVALID_ARGUMENT",
        )
    origin = observation["originLPS"]
    step_u = observation["stepULPS"]
    step_v = observation["stepVLPS"]
    return (
        _normalize_zero(float(origin[0]) + float(u) * float(step_u[0]) + float(v) * float(step_v[0])),
        _normalize_zero(float(origin[1]) + float(u) * float(step_u[1]) + float(v) * float(step_v[1])),
        _normalize_zero(float(origin[2]) + float(u) * float(step_u[2]) + float(v) * float(step_v[2])),
    )


def world_lps_to_pixel(
    observation: Mapping[str, Any],
    world_lps: Sequence[float],
) -> dict[str, Any]:
    """
    Exact inverse projection of a 3D patient LPS point onto an observation plane
    spanned by (stepULPS, stepVLPS), using 2x2 Gram normal equations.
    """
    origin = observation["originLPS"]
    step_u = observation["stepULPS"]
    step_v = observation["stepVLPS"]
    width_px = int(observation["widthPx"])
    height_px = int(observation["heightPx"])

    dx = float(world_lps[0]) - float(origin[0])
    dy = float(world_lps[1]) - float(origin[1])
    dz = float(world_lps[2]) - float(origin[2])

    ux, uy, uz = float(step_u[0]), float(step_u[1]), float(step_u[2])
    vx, vy, vz = float(step_v[0]), float(step_v[1]), float(step_v[2])

    a = ux * ux + uy * uy + uz * uz
    b = ux * vx + uy * vy + uz * vz
    c = vx * vx + vy * vy + vz * vz
    det = a * c - b * b

    if not math.isfinite(det) or abs(det) <= 1e-18:
        raise ValidationError(
            "Observation plane step vectors (stepULPS, stepVLPS) are degenerate.",
            code="INVALID_ARGUMENT",
        )

    du = dx * ux + dy * uy + dz * uz
    dv = dx * vx + dy * vy + dz * vz

    u = _normalize_zero((c * du - b * dv) / det)
    v = _normalize_zero((a * dv - b * du) / det)
    projected = pixel_to_world_lps(observation, u, v)

    rx = float(world_lps[0]) - projected[0]
    ry = float(world_lps[1]) - projected[1]
    rz = float(world_lps[2]) - projected[2]
    plane_distance_mm = _normalize_zero(math.sqrt(rx * rx + ry * ry + rz * rz))

    in_bounds = (
        -0.5 <= u <= width_px - 0.5
        and -0.5 <= v <= height_px - 0.5
    )

    return {
        "u": u,
        "v": v,
        "inBounds": in_bounds,
        "planeDistanceMm": plane_distance_mm,
        "projectedLPS": list(projected),
    }


def voxel_xyz_to_world_lps(
    voxel_to_world: Sequence[float],
    x: float,
    y: float,
    z: float,
) -> tuple[float, float, float]:
    """
    Map a 3D voxel center coordinate `(x, y, z)` into patient LPS millimeters using
    a row-major 4x4 `voxelToWorld` affine matrix (pure Python, zero NumPy).
    """
    if len(voxel_to_world) != 16:
        raise ValidationError(
            "voxel_to_world must contain exactly 16 numbers.",
            code="INVALID_ARGUMENT",
            details={"field": "voxelToWorld"},
        )
    if not (_is_finite_number(x) and _is_finite_number(y) and _is_finite_number(z)):
        raise ValidationError(
            "Voxel coordinates (x, y, z) must be finite numbers.",
            code="INVALID_ARGUMENT",
        )
    m = [float(v) for v in voxel_to_world]
    fx, fy, fz = float(x), float(y), float(z)
    wx = m[0] * fx + m[1] * fy + m[2] * fz + m[3]
    wy = m[4] * fx + m[5] * fy + m[6] * fz + m[7]
    wz = m[8] * fx + m[9] * fy + m[10] * fz + m[11]
    return (_normalize_zero(wx), _normalize_zero(wy), _normalize_zero(wz))


def validate_roi_ijk(
    roi_ijk: Sequence[int],
    dimensions_xyz: Sequence[int],
    *,
    field_name: str = "roiIjk",
) -> tuple[int, int, int, int, int, int]:
    """Validate a half-open 3D voxel ROI `[x0, x1, y0, y1, z0, z1]` within `[nx, ny, nz]`."""
    if not isinstance(roi_ijk, (list, tuple)) or len(roi_ijk) != 6 or not all(_is_int(v) for v in roi_ijk):
        raise ValidationError(
            f"{field_name} must be a 6-element integer sequence [x0, x1, y0, y1, z0, z1].",
            code="INVALID_ARGUMENT",
            details={"field": field_name},
        )
    x0, x1, y0, y1, z0, z1 = (int(v) for v in roi_ijk)
    nx, ny, nz = (int(v) for v in dimensions_xyz)
    if not (0 <= x0 < x1 <= nx and 0 <= y0 < y1 <= ny and 0 <= z0 < z1 <= nz):
        raise ValidationError(
            f"{field_name} {[x0, x1, y0, y1, z0, z1]} must satisfy 0 <= start < end within grid {[nx, ny, nz]}.",
            code="INVALID_ARGUMENT",
            details={
                "field": field_name,
                "roiIjk": [x0, x1, y0, y1, z0, z1],
                "dimensionsXYZ": [nx, ny, nz],
                "reason": "OUT_OF_GRID_BOUNDS",
            },
        )
    return (x0, x1, y0, y1, z0, z1)


def compute_roi_grid(
    source_grid: Mapping[str, Any],
    roi_ijk: Sequence[int],
) -> tuple[dict[str, Any], list[float]]:
    """
    Compute the exact local `RegularGrid` and `cropToSourceAffine` for a half-open
    ROI `[x0, x1, y0, y1, z0, z1]` inside `source_grid`:
        local_voxel_to_world = source_voxel_to_world @ T(x0, y0, z0)
    Matches Core's `algorithm.readRoiInput` and `segmentation.readMask` exact float64 arithmetic.
    """
    validated = validate_regular_grid(source_grid)
    dims = validated["dimensionsXYZ"]
    x0, x1, y0, y1, z0, z1 = validate_roi_ijk(roi_ijk, dims)
    rx, ry, rz = x1 - x0, y1 - y0, z1 - z0
    m = [float(v) for v in validated["voxelToWorld"]]
    ox, oy, oz = voxel_xyz_to_world_lps(m, x0, y0, z0)

    roi_mat = [
        _normalize_zero(m[0]),
        _normalize_zero(m[1]),
        _normalize_zero(m[2]),
        ox,
        _normalize_zero(m[4]),
        _normalize_zero(m[5]),
        _normalize_zero(m[6]),
        oy,
        _normalize_zero(m[8]),
        _normalize_zero(m[9]),
        _normalize_zero(m[10]),
        oz,
        0.0,
        0.0,
        0.0,
        1.0,
    ]
    crop_to_source_affine = [
        1.0, 0.0, 0.0, _normalize_zero(float(x0)),
        0.0, 1.0, 0.0, _normalize_zero(float(y0)),
        0.0, 0.0, 1.0, _normalize_zero(float(z0)),
        0.0, 0.0, 0.0, 1.0,
    ]
    roi_grid = {
        "schemaVersion": SCHEMA_VERSION,
        "spatial": dict(validated["spatial"]),
        "dimensionsXYZ": [rx, ry, rz],
        "voxelToWorld": roi_mat,
        "storageOrder": str(validated["storageOrder"]),
        "dtype": str(validated["dtype"]),
    }
    return roi_grid, crop_to_source_affine


def assert_grids_match(
    actual_grid: Mapping[str, Any],
    expected_grid: Mapping[str, Any],
    *,
    atol: float = 1e-9,
    operation_id: str | None = None,
) -> None:
    """Verify two RegularGrid definitions share identical spatial frame, dimensions, storage order, and affine."""
    left = validate_regular_grid(actual_grid)
    right = validate_regular_grid(expected_grid)

    if left["spatial"]["frameId"] != right["spatial"]["frameId"]:
        raise ValidationError(
            "Spatial frameId mismatch between local grid and target segmentation grid.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={
                "reason": "FRAME_ID_MISMATCH",
                "actualFrameId": left["spatial"]["frameId"],
                "expectedFrameId": right["spatial"]["frameId"],
            },
            operation_id=operation_id,
        )
    if list(left["dimensionsXYZ"]) != list(right["dimensionsXYZ"]):
        raise ValidationError(
            f"Grid dimensionsXYZ mismatch: {list(left['dimensionsXYZ'])} != {list(right['dimensionsXYZ'])}.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={
                "reason": "DIMENSIONS_MISMATCH",
                "actualDimensionsXYZ": list(left["dimensionsXYZ"]),
                "expectedDimensionsXYZ": list(right["dimensionsXYZ"]),
            },
            operation_id=operation_id,
        )
    if left["storageOrder"] != right["storageOrder"]:
        raise ValidationError(
            f"Grid storageOrder mismatch: {left['storageOrder']!r} != {right['storageOrder']!r}.",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={"reason": "STORAGE_ORDER_MISMATCH"},
            operation_id=operation_id,
        )
    left_m = [float(v) for v in left["voxelToWorld"]]
    right_m = [float(v) for v in right["voxelToWorld"]]
    max_diff = max(abs(a - b) for a, b in zip(left_m, right_m, strict=True))
    if max_diff > atol:
        raise ValidationError(
            f"Grid voxelToWorld affine mismatch (max entry delta {max_diff:.3e} > {atol:.1e}).",
            code="SPATIAL_MISMATCH",
            http_status=422,
            details={
                "reason": "AFFINE_MISMATCH",
                "maxEntryDelta": max_diff,
                "tolerance": atol,
            },
            operation_id=operation_id,
        )
