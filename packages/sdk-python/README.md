# `medical-spatial` — Lightweight Python SDK for Medical Spatial Core

Pure-Python HTTP client SDK (`import medical_spatial`) for connecting Jupyter notebooks, batch scripts, and external workflows to a local **Medical Spatial Core** service.

- **Minimal runtime dependencies**: base install depends only on `httpx` (zero `vtk`, zero `SimpleITK`, zero `numpy`, zero `scipy`).
- **Optional `[numpy]` array exchange**: install `medical-spatial[numpy]` to lazily allocate ZYX C-order `numpy.ndarray` local ROI subvolumes and binary masks (`LocalVolumeRoi` / `LocalMaskRoi`) with verified ZYX↔XYZ affine/origin/offset geometry, zero server mutation before explicit submit, validated draft/patch/algorithm writeback, overlap preservation, and review submission.
- **Full protocol parity**: shares operation catalog, pinned immutable revisions, observations, physical volume computations, drafts, patches, external algorithm gateway, reviews, spatial comments/deliveries, RFC 9110 Range binary asset reads, protocol/schema negotiation (`426`), and structured error semantics with `@medical-spatial/sdk` and `medical` CLI.

## Installation

### 1. Base install (zero NumPy / VTK / SimpleITK)

```bash
uv venv .clean-venv-base
uv pip install --python .clean-venv-base dist/medical_spatial-0.1.0-py3-none-any.whl
```

### 2. Optional `[numpy]` array install (zero VTK / SimpleITK)

```bash
uv venv .clean-venv-numpy
uv pip install --python .clean-venv-numpy "dist/medical_spatial-0.1.0-py3-none-any.whl[numpy]"
```

> Importing `medical_spatial` NEVER eagerly imports `numpy`. NumPy is loaded lazily ONLY when calling an explicit array helper (`read_mask_array`, `read_roi_arrays`, `apply_mask_array`, `submit_mask_array`, `require_numpy`, etc.). Calling array helpers without `[numpy]` raises `OptionalDependencyError(code="OPTIONAL_DEPENDENCY_MISSING")`.

### Development (locked `uv` environment)

```bash
uv sync --directory packages/sdk-python --locked --extra numpy
uv run --directory packages/sdk-python --locked --extra numpy pytest -v
uv build --directory packages/sdk-python --sdist --wheel
```

## Minimal Notebook / Script Quickstart (Base Install)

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

## Local NumPy ROI Roundtrip, Draft Writeback & Review (`[numpy]` Extra)

- **Axis & affine convention**: NumPy arrays use `ZYX` C-order (`shape == (dz, dy, dx)` matching Core's `x-fastest` storage), while `voxelToWorld` 4×4 affines map `(x, y, z)` voxel centers to patient LPS mm. `roi.local_zyx_to_world_lps(lz, ly, lx)` matches `roi.global_xyz_to_world_lps(x0 + lx, y0 + ly, z0 + lz)` to `< 1e-12 mm`.
- **Multi-object explicit target**: reading or writing masks always requires an explicit `segment_id` (never silently defaults to segment 0).
- **Zero mutation before explicit submit**: mutating `roi.array` in Python memory never changes server revisions or digests until `apply_mask_array` or `algorithm.submit_mask_array` is called. Untouched overlapping segments are preserved bit-for-bit.

```python
from medical_spatial import MedicalSpatialClient

with MedicalSpatialClient.connect(
    workspace_dir="./research-workspace",
    token="<bearer-token>",
) as client:
    project = client.projects.open("proj-liver-01")
    roi_ijk = [4, 13, 3, 10, 2, 7]

    # 1. Explicit ROI read (allocates ZYX uint8 NumPy array only here)
    bundle = project.algorithm.read_roi_arrays(
        "vol-001@1",
        roi_ijk=roi_ijk,
        source_segmentation="seg-001@1",
        segment_id="seg-tumor",
    )
    edited = bundle.mask.copy_array()
    edited[0, 0, 0:3] = 1  # local memory only — server digests unchanged!

    # 2. Open draft & explicitly submit with independent caller/Core provenance
    draft = project.drafts.create("seg-001@1", idempotency_key="run-01/draft")
    upload_ref = project.algorithm.upload_mask_array(
        edited,
        expected_roi_dimensions_xyz=bundle.mask.dimensions_xyz,
    )
    saved = project.algorithm.submit_mask_array(
        edited,
        result_type="local-mask-draft",
        target_grid=bundle.source_grid,
        target_segment_id="seg-tumor",
        offset_ijk=bundle.offset_xyz,
        draft_id=draft["draft"]["draftId"],
        expected_head=draft["head"],
        authorized_roi_ijk=roi_ijk,
        declared_algorithm={
            "algorithmName": "notebook-roi-refiner",
            "algorithmVersion": "1.0.0",
            "environment": "python-3.12-numpy-2",
            "parameters": {"roiIjk": roi_ijk},
        },
        declared_inputs={
            "sourceVolume": bundle.source_volume.to_dict(),
            "sourceVolumeDigestSha256": bundle.source_volume_digest_sha256,
            "sourceSegmentation": bundle.mask.segmentation.to_dict(),
            "sourceSegmentationContentDigestSha256": bundle.mask.source_segmentation_content_digest_sha256,
            "sourceSegmentLogicalMaskSha256": bundle.mask.source_segment_logical_mask_sha256,
            "verifiedInputDigestSha256": bundle.verified_input_digest_sha256,
        },
        upload=upload_ref,
        idempotency_key="run-01/submit",
    )

    # 3. Validate candidate & submit for human review
    val = project.reviews.validate_candidate(saved["publishedArtifact"], draft_id=draft["draft"]["draftId"])
    review = project.drafts.submit_review(
        draft_id=draft["draft"]["draftId"],
        expected_candidate=saved["publishedArtifact"],
        validation_id=val["validationId"],
        expected_content_hash=val["contentHash"],
        idempotency_key="run-01/review",
    )
```

## Error Handling & Recovery

All API and transport failures raise structured `MedicalSpatialError` subclasses preserving `code`, `details`, `retryable`, `http_status`, `operation_id`, and `suggestions`:

- **Missing optional NumPy (`OptionalDependencyError`)**: raised with `code="OPTIONAL_DEPENDENCY_MISSING"` when calling array helpers in a base install without `[numpy]`.
- **Network timeout (`NetworkTimeoutError`)**: retry `draft.create`, `apply_mask_array` / `algorithm.submit_mask_array` (reusing `upload_ref`), or `draft.submit_review` using the **same `idempotency_key`** to retrieve the original committed job or receipt without duplicates.
- **Stale head (`ConflictError`, HTTP 409)** / **Wrong axis, dtype, or out-of-ROI (`ValidationError` / `PermissionDeniedError`)**: rejected cleanly without advancing the draft.
- **Auth expiry / revocation (`AuthenticationError` / `PermissionDeniedError`)**: call `client.set_token(fresh_token)` to re-authenticate cleanly on the same client.
- **Process restart recovery**: submit with `wait=False`, persist `handle.job_id`, and in a new Python process call `client.jobs.resume(job_id)` to retrieve the terminal result and receipt.

## Dependency Graph

- **Base install (`medical-spatial`)**: `httpx>=0.27,<1.0` (`anyio`, `certifi`, `httpcore`, `h11`, `idna`, `typing-extensions`). Zero `numpy`, zero `vtk`, zero `SimpleITK`, zero `scipy`.
- **Optional array extra (`medical-spatial[numpy]`)**: adds `numpy>=2.0,<3.0` (still zero `vtk`, zero `SimpleITK`, zero `scipy`).
