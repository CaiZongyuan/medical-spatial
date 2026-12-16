# `medical-spatial` — Lightweight Python SDK for Medical Spatial Core

Pure-Python HTTP client SDK (`import medical_spatial`) for connecting Jupyter notebooks, batch scripts, and external workflows to a local **Medical Spatial Core** service.

- **Minimal runtime dependencies**: depends only on `httpx` (zero `vtk`, zero `SimpleITK`, zero `numpy`, zero `scipy` in base install).
- **Full protocol parity**: shares operation catalog, pinned immutable revisions, observations, physical volume computations, spatial comments/deliveries, RFC 9110 Range binary asset reads, protocol/schema negotiation (`426`), and structured error semantics with `@medical-spatial/sdk` and `medical` CLI.

## Installation

### From a built wheel in a clean environment

```bash
uv venv .clean-venv
uv pip install --python .clean-venv dist/medical_spatial-0.1.0-py3-none-any.whl
```

### Development (locked `uv` environment)

```bash
uv sync --directory packages/sdk-python --locked
uv run --directory packages/sdk-python --locked pytest -v
uv build --directory packages/sdk-python --sdist --wheel
```

## Minimal Notebook / Script Quickstart

```python
from medical_spatial import MedicalSpatialClient

# 1. Connect via local workspace discovery (.service/discovery.json) or explicit base_url
with MedicalSpatialClient.connect(
    workspace_dir="./research-workspace",
    token="<bearer-token>",
) as client:
    # 2. Check service health & discover registered operations
    health = client.health()
    operations = client.list_operations()

    # 3. Open a project and inspect pinned revisions
    project = client.projects.open("proj-liver-01")
    catalog = project.inspect()
    seg_detail = project.artifacts.inspect("seg-001@1")

    # 4. Read headless slice observation & download PNG bytes with SHA-256 verification
    obs = project.observations.slice("vol-001@1", plane="axial", slice_index=5)
    png = project.assets.read(obs["image"]["assetId"])
    assert png.sha256_verified is True

    # 5. Compute physical volume (mm^3 and mL) and recover jobs across restarts
    vol = project.spatial.volume(
        "seg-001@1",
        segment_id="seg-1-liver",
        idempotency_key="notebook-vol-01",
    )
    for seg in vol["segments"]:
        print(seg["segmentId"], seg["voxelCount"], seg["volumeMm3"], "mm^3", seg["volumeMl"], "mL")

    # 6. Query spatial comments & deliveries
    comments = project.comments.list()
    deliveries = project.comments.list_deliveries()
```

## Error Handling & Recovery

All API and transport failures raise structured `MedicalSpatialError` subclasses preserving `code`, `details`, `retryable`, `http_status`, `operation_id`, and `suggestions`:

- **Network timeout (`NetworkTimeoutError`)**: retry write/compute calls using the **same `idempotency_key`** to retrieve the original committed job or receipt without duplicate mutations.
- **Auth expiry / revocation (`AuthenticationError` / `PermissionDeniedError`)**: call `client.set_token(fresh_token)` to re-authenticate cleanly on the same client.
- **Job cancellation (`JobCancelledError`)**: call `client.jobs.cancel(job_id)` to stop an in-flight job cleanly.
- **Process restart recovery**: submit with `wait=False`, persist `handle.job_id`, and in a new Python process call `client.jobs.resume(job_id)` to retrieve the terminal result and receipt.

## Dependency Graph (Base Install)

```text
medical-spatial v0.1.0
└── httpx v0.29.0
    ├── anyio v4.16.0
    │   ├── idna v3.22
    │   └── typing-extensions v4.16.0
    ├── certifi v2026.11.20
    ├── httpcore v1.0.9
    │   ├── certifi v2026.11.20
    │   └── h11 v0.16.0
    └── idna v3.22
```

> Zero native scientific libraries (`vtk`, `SimpleITK`, `numpy`, `scipy`) are required or imported in the base SDK. Optional NumPy array exchange is introduced separately in MS-59.
