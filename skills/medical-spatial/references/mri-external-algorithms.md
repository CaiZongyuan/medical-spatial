# MRI, Non-HU Windowing, Lossless NIfTI Export & External Algorithms (FSL BET / FLIRT)

This reference documents the four-stage MRI & external neuroimaging workflow built on Medical Spatial Core's public contracts (`export.volumeNifti`, `spatial.importFlirtRegistration`, `algorithm.submitResult`, and `ExternalCliAiProviderAdapter`).

## 1. Stage 1 — Non-HU MRI Import, Robust Windowing & Lossless NIfTI Export

### 1.1 Non-HU Import & Display Calibration

Import 3D structural MRI volumes (T1, T2, FLAIR, etc.) via `nifti.importVolume` with explicit modality and non-HU intensity unit:

```bash
medical nifti inspect --path <t1.nii.gz> --json

medical nifti import-volume \
  --path <t1.nii.gz> \
  --name "T1 Structural MRI" \
  --modality MR \
  --intensity-unit signal \
  --idempotency-key <k-import-t1> \
  --wait --json
```

Core parses and preserves:
- **NIfTI calibration range**: `cal_min` / `cal_max` from NIfTI-1 (`float32`, bytes `124..132`) and NIfTI-2 (`float64`, bytes `192..208`).
- **NiiVue-style center-50% 2%–98% robust windowing**: extracts the central 50% sub-volume along each axis (excluding dominant exact-zero MRI air background when intensities are non-negative) and emits `displayWindow` / `intensityCalibration`:
  ```json
  {
    "calMin": null,
    "calMax": null,
    "robustMin": 12.5,
    "robustMax": 842.0,
    "recommendedWindowWidth": 829.5,
    "recommendedWindowLevel": 427.25,
    "source": "robust_center50_p2_p98"
  }
  ```
  Priority order for `source`: `"cal_minmax"` (when header `cal_max > cal_min`) → `"robust_center50_p2_p98"` → `"minmax"`.
- **Oblique angle & affine shear diagnostics**: `obliqueAngleDeg`, `hasObliqueOrientation`, `maxShearCosine`, and `isSheared`. Sheared affines exceeding regular-grid orthogonality tolerance fail closed (`SPATIAL_MISMATCH`, `AFFINE_SHEAR_EXCEEDS_TOLERANCE`) during volume import rather than silently resampling.
- **Non-HU readouts**: `image.slice`, `image.sample`, `observation.bundle`, `@medical-spatial/imaging`, and Studio never label MRI/non-HU intensities as `"HU"`. `image.sample` and viewer readouts expose `calibratedValue` + `intensityUnit` (`hu: null` when `intensityUnit !== "HU"`), and `image.slice` auto-selects `displayWindow` when explicit `--ww`/`--wl` are omitted.

### 1.2 Lossless `export.volumeNifti` & Python SDK `download_nifti()`

Export any pinned scalar volume (CT DICOM or NIfTI MRI) to lossless NIfTI-1 (`.nii` / `.nii.gz`) or NIfTI-2 converting canonical LPS `voxelToWorld` back to NIfTI RAS+ via `diag(-1, -1, 1, 1) @ M_lps` with exact `sform`, orthogonal `qform`, `xyzt_units = mm`, `cal_min`/`cal_max`, `scl_slope`/`scl_inter`, and self-verified `<= 1e-4 mm` geometry + bit-exact voxel parity:

```bash
# CLI: export and download SHA-256-verified NIfTI locally
medical export volume-nifti \
  --project <projId> \
  --volume <volId>@<rev> \
  --gzip \
  --out ./t1_export.nii.gz \
  --idempotency-key <k-exp-t1> \
  --json
```

```python
# Python SDK (pure HTTP + stdlib, zero numpy/SimpleITK/VTK required):
from medical_spatial import MedicalSpatialClient

with MedicalSpatialClient(base_url, token=token, workspace_id=ws_id) as client:
    project = client.projects.open(project_id)
    dl = project.download_nifti("vol_t1@1", "./t1_export.nii.gz")
    assert dl["sha256Verified"] is True
```

`download_nifti()` streams `/v1/assets/{assetId}` in chunks to a temporary sibling file, verifies exact SHA-256 and `byteLength`, and atomically replaces the destination path.

## 2. Stage 2 — License-Isolated External FSL `BET` Brain Extraction

> **Strict Non-Commercial License Boundary**: FSL (FMRIB Software Library) is non-commercial academic software and is **NEVER bundled** into Medical Spatial Core or `engine/spatial`. Operators must explicitly install and opt into external FSL `bet` execution.

Two sanctioned external execution paths exist (both enforce `shell: false` argument arrays, isolated temp directories cleaned in `finally`, zero local filesystem path leaks, strict exact `RegularGrid` mask validation with zero silent resampling, and human-reviewable unapproved candidate submission via `algorithm.submitResult` with `approvedHead: null`):

1. **Server opt-in `ExternalCliAiProviderAdapter` (`fsl_bet`)**:
   - Configure `createFslBetExternalCliHandler({ runtime: "native" | "wsl", executable, prefixArgs, fractionalIntensity, timeoutMs })` on the server's `ExternalCliAiProviderAdapter`.
   - On Linux/macOS use `runtime: "native"` (`bet`); on Windows use `runtime: "wsl"` (defaults to `wsl -- bet`, automatically mapping temp paths to `/mnt/<drive>/...`).
   - Run through `ai.runSegmentation` with `modelId: "fsl_bet"`. Any mask whose dimensions or LPS affine diverge from the input `RegularGrid` fails closed with `SPATIAL_MISMATCH`.
2. **Standalone Python SDK bridge (`packages/sdk-python/examples/fsl_bet_external.py`)**:
   - Calls `project.download_nifti(...)` → invokes user-installed `bet` (or `wsl bet` via `--wsl`) → validates exact NIfTI header `RegularGrid` parity → submits the validated binary mask via `project.algorithm.submit_result(...)` with non-commercial FSL provenance (`algorithmName: "fsl-bet"`, `bundled: false`).

## 3. Stage 3 — T1 ↔ T2 FSL `FLIRT` Registration (`FLIRT → LPS`)

FSL `FLIRT` 4×4 `.mat` matrices operate in **FSL scaled-voxel coordinates**, NOT world RAS or patient LPS millimeters, and apply an **X-axis flip** (`i' = (nx - 1) - i`) independently to every **neurological** volume (`det(M_ras[:3, :3]) > 0`) while keeping **radiological** volumes (`det(M_ras[:3, :3]) < 0`) unflipped.

`spatial.importFlirtRegistration` performs exact pure-NumPy conversion aligned with `fslpy` / FSL `convert_xfm` (zero VTK/SimpleITK loaded):

1. Convert both volumes' canonical LPS affines to NIfTI RAS+: `M_ras = diag(-1, -1, 1, 1) @ M_lps`.
2. Compute column voxel spacings `(sx, sy, sz) = ||M_ras[:3, col]||_2` and individual volume handedness from `det(M_ras[:3, :3])`:
   - Radiological (`det < 0`): `S_fsl = diag(sx, sy, sz, 1)`
   - Neurological (`det > 0`): `S_fsl = [[-sx, 0, 0, (nx - 1) * sx], [0, sy, 0, 0], [0, 0, sz, 0], [0, 0, 0, 1]]`
3. Compute exact invertible patient-LPS transforms:
   - `movingToFixedLPS = M_dst_lps @ inv(S_dst) @ F @ S_src @ inv(M_src_lps)`
   - `fixedToMovingLPS = inv(movingToFixedLPS)` (verified `||M @ M_inv - I||_max <= 1e-6`)
4. Persist an immutable `"registration"` artifact carrying handedness provenance (`movingHandedness`, `fixedHandedness`, `xAxisFlipAppliedMoving`, `xAxisFlipAppliedFixed`) that plugs directly into `spatial.transformPoint` and `spatial.resample`!

```bash
# Import a 4x4 FSL FLIRT .mat file (CLI reads the file locally; never sends local paths to Core)
medical spatial import-flirt \
  --project <projId> \
  --fixed <t1Vol@rev> \
  --moving <t2Vol@rev> \
  --matrix ./t2_to_t1_flirt.mat \
  --transform-type affine \
  --idempotency-key <k-flirt> \
  --json

# Immediately transform LPS landmarks using the persisted registration artifact
medical spatial transform-point \
  --project <projId> \
  --source <t2Vol@rev> \
  --target <t1Vol@rev> \
  --registration <regId>@1 \
  --points "12.5,-18.0,44.2" \
  --direction source-to-target \
  --json

# Immediately resample T2 volume or segmentation onto the T1 grid using the registration artifact
medical spatial resample \
  --project <projId> \
  --source <t2Vol@rev> \
  --target-grid <t1Vol@rev> \
  --registration <regId>@1 \
  --interpolation linear \
  --idempotency-key <k-resample> \
  --json
```

```python
# Python SDK equivalent
reg = project.import_flirt_registration(
    fixed_volume="vol_t1@1",
    moving_volume="vol_t2@1",
    matrix_path="./t2_to_t1_flirt.mat",
)
transformed = project.spatial.transform_point(
    [[12.5, -18.0, 44.2]],
    source_artifact="vol_t2@1",
    target_artifact="vol_t1@1",
    registration=reg["registration"],
    direction="source-to-target",
)
```

## 4. Stage 4 — 4D fMRI / DWI Fail-Closed Guards & Future Modality Seams

- **4D fMRI / DWI fail-closed guard**: Importing or inspecting a NIfTI volume with `dim[0] >= 4` and `dim[4] > 1` fails closed with `UNSUPPORTED_FORMAT` (`details.reason = "NIFTI_4D_TEMPORAL_NOT_YET_ENABLED"`), returning sanitized `temporalLength`, `trSeconds` (when temporal `xyzt_units` is encoded), and actionable guidance instead of crashing or silently dropping timepoints.
- **DWI bvec rotation seam**: `medical_spatial_engine.flirt_registration.rotate_bvecs_by_registration(bvecs, moving_to_fixed_lps)` computes the pure orthogonal rotational component via polar decomposition (`SVD`), preserving `b0` zero vectors `[0, 0, 0]` and unit-normalizing non-zero diffusion gradient directions.
- **Preserved architecture seams**:
  - `InteractivePromptAiProviderAdapter` (`apps/server/src/ai-providers/interactive-prompt-provider.ts`) for future interactive promptable segmentation (MedSAM / nnInteractive).
  - Whole-Slide Imaging / digital pathology seam (`docs/research/pathology.md`).
  - Range-capable CAS asset streaming (`readAssetRange` / HTTP `Range`) ready for future chunked OME-Zarr v3 backing.
