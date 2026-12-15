# TCIA Colorectal-Liver-Metastases Default Public Fixture (`CRLM-CT-1005`)

Reproducible public CT + multi-frame `BINARY` DICOM SEG fixture locked for **Medical Spatial** (`MS-01` / `DATA-01`).

## Files in This Directory

- `manifest.json` — Locked manifest (`schemaVersion: 1`, `manifestVersion: 1.0.0`) recording TCIA release metadata, `CRLM-CT-1005` study/series/instance UIDs, all 142 file byte lengths and SHA-256 digests, verified `Explicit VR Little Endian` transfer syntax, `BINARY` segmentation type, expected `RegularGrid` (`512×512×141`, LPS mm), 5 segments with bounding boxes and overlap matrix, 6 verifiable landmarks, separate CT/SEG CC BY 4.0 licensing, and excluded candidate records.
- `blind-eval-policy.json` — Machine-enforced separation between this visible default public case (`CRLM-CT-1005`) and the untouched Agent blind-evaluation holdout range (`CRLM-CT-1150..CRLM-CT-1198`).
- `fetch.py` — Standalone PEP 723 `uv` script that fetches the exact CT and SEG series from TCIA NBIA API into an empty `--out` directory, enforces `blind-eval-policy.json`, extracts DICOM files deterministically, and optionally runs verification (`--verify`).
- `verify.py` — Standalone PEP 723 `uv` script that verifies a local directory against `manifest.json` (inventory, byte lengths, SHA-256, actual TransferSyntaxUID, CT physical regularity & `RegularGrid`, SEG `BINARY` type & frame-to-CT alignment, per-segment voxel counts/bboxes/overlaps, and landmarks). Outputs clean structured JSON with no leaked host paths and exits `0` on pass or `1` on failure.
- `ATTRIBUTION.md` — CC BY 4.0 license terms, citations, modification statements, and redistribution rules for both CT images and DICOM SEG labels.
- `tests/test_verify.py` — Automated public-entrypoint tests covering happy path, missing/unexpected files, 1-byte SHA-256 corruption, unsupported transfer syntax, non-BINARY (`FRACTIONAL`/`LABELMAP`) SEG, dangling/misaligned SEG frames, irregular CT spacing, and blind-eval policy enforcement.

## Quick Start (Reproducible Fetch & Verify)

Prerequisites: `uv` with Python 3.12 and network access to `services.cancerimagingarchive.net`.

> On networks requiring an HTTP proxy (e.g. `http://<proxy-host>:<port>`), set `HTTPS_PROXY` and `HTTP_PROXY` before running `fetch.py`.

### 1. Fetch into an empty directory and verify

```powershell
uv run --python 3.12 fixtures/tcia-crlm/fetch.py `
  --out <EMPTY_TARGET_DIR> `
  --verify `
  --report <REPORT_JSON_PATH>
```

### 2. Verify an existing local directory

```powershell
uv run --python 3.12 fixtures/tcia-crlm/verify.py `
  --dir <LOCAL_DATA_DIR> `
  --report <REPORT_JSON_PATH>
```

### 3. Run automated verification tests (offline, synthetic DICOMs)

```powershell
uv run --python 3.12 --with pytest --with pydicom==3.0.2 --with numpy==2.5.5 `
  pytest -v -p no:cacheprovider fixtures/tcia-crlm/tests
```

## Key Spatial & Anatomical Properties (`CRLM-CT-1005`)

- **Dimensions (`XYZ`)**: `512 × 512 × 141` (`storageOrder: x-fastest`, array `[z, y, x]`, `dtype: int16`)
- **Spacing (`XYZ`, mm)**: `0.771484 × 0.771484 × 1.5` (note: CT `SliceThickness` tag is `2.5 mm`, while physical spacing along `+Z` normal is `1.5 mm` with `0.0 mm` deviation and `0.0 mm` lateral drift)
- **Origin (`LPS`, mm)**: `[-197.5, -213.5, -423.0]`
- **Orientation (`IOP`)**: `[1, 0, 0, 0, 1, 0]` (`PatientPosition: FFS`; `InstanceNumber` runs descending `183..43` along `+Z`, requiring physical normal sorting)
- **Rescale**: `RescaleSlope = 1.0`, `RescaleIntercept = -1024.0`, default window `W=400 / L=40`
- **Transfer Syntax**: `1.2.840.10008.1.2.1` (`Explicit VR Little Endian`) for all 141 CT instances and the SEG instance
- **SEG Segments (`BINARY`, 384 frames, `BitsAllocated=1`)**:
  1. `Liver` — 1,413,327 voxels (1,261.7920 mL), 99/141 non-empty slices
  2. `Liver Remnant` — 1,043,907 voxels (931.9807 mL), 99/141 non-empty slices
  3. `Hepatic` (Vein) — 15,027 voxels (13.4158 mL), 83/141 non-empty slices (`85` SEG frames, `2` all-zero)
  4. `Portal` (Vein) — 10,136 voxels (9.0492 mL), 63/141 non-empty slices (`71` SEG frames, `8` all-zero)
  5. `Tumor_1` (Mass) — 52,187 voxels (46.5916 mL), 30/141 non-empty slices (`100%` inside `Liver`, `0` voxels overlapping `Liver Remnant`)

## License & Blind-Test Policy

- See [`ATTRIBUTION.md`](./ATTRIBUTION.md) for separate CT and SEG CC BY 4.0 licensing and redistribution conditions.
- See [`blind-eval-policy.json`](./blind-eval-policy.json) for blind-evaluation holdout separation rules.
