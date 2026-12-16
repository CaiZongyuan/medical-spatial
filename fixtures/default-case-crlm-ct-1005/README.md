# Default Clinical Case Pack — TCIA `CRLM-CT-1005` (Alpha 1 Offline)

Locked metadata manifest, attribution notice, and reproducible offline build/verification instructions for the **Medical Spatial Alpha 1** default clinical case (`CRLM-CT-1005`, TCIA `Colorectal-Liver-Metastases`, DOI `10.7937/QXK2-QG03`, **CC BY 4.0**).

## Contents Committed to Git

> Raw `.dcm` binaries are **never** committed to git. Only locked metadata, integrity digests, and public instructions live here.

- `manifest.json` — Locked pack manifest (`manifestSchemaVersion: 1`, `packVersion: "1.0.0"`) containing:
  - Source provenance, DOI, and CC BY 4.0 licensing metadata,
  - Explicit **content origin classification** (`original-imaging`, `reference-segmentation`, `initial-display-scene`, `prediction: none`, `manual-human-edit: empty initially`),
  - Default initial display scene parameters (`2×2` MPR+3D layout, Liver W/L `150/30`, crosshair `[124, 167, 87]`, segment visibility/opacity, 3D orbit camera),
  - Verified patient-LPS reference landmarks,
  - Complete SHA-256 and byte-length inventory of all `142` DICOM files (`141` CT slices + `1` multi-frame BINARY SEG) plus deterministic `aggregateInventorySha256`.
- `LICENSE-NOTICE.md` — Full CC BY 4.0 attribution, dataset & TCIA citations, modification statement, and redistribution notice (copied verbatim into every built local pack).

---

## Step 1: Obtain Raw `CRLM-CT-1005` DICOM Files (One-Time Network Step)

If you do not already have a local verified copy of `CRLM-CT-1005`, fetch it directly from TCIA using the locked fixture fetcher:

```powershell
uv run --python 3.12 fixtures/tcia-crlm/fetch.py `
  --out <RAW_CRLM_SOURCE_DIR> `
  --verify
```

## Step 2: Build the Verifiable Local Default Case Pack (100% Offline)

Assemble a self-contained, integrity-verified local default case pack from `<RAW_CRLM_SOURCE_DIR>`:

```powershell
node scripts/default-case-pack.mjs build `
  --source <RAW_CRLM_SOURCE_DIR> `
  --out <LOCAL_CASE_PACK_DIR> `
  --json
```

The builder checks every single one of the `142` source DICOM files against the locked SHA-256 manifest before copying, writes `pack-manifest.json`, `initial-display-scene.json`, and `LICENSE-NOTICE.md`, and re-verifies the assembled output directory.

## Step 3: Verify Pack Integrity (Positive & Tamper Detection)

Verify any local default case pack before opening it offline:

```powershell
node scripts/default-case-pack.mjs verify `
  --pack <LOCAL_CASE_PACK_DIR> `
  --json
```

The verifier exits `0` on an intact pack and exits `1` with structured machine-readable error codes on any defect:

- `PACK_VERSION_MISMATCH` — incompatible `packVersion` or `manifestSchemaVersion`
- `FILE_DIGEST_MISMATCH` — bit-flipped / corrupted CT DICOM, SEG DICOM, scene JSON, or license notice
- `MISSING_PACK_FILE` — missing CT slice, SEG file, scene JSON, or license notice
- `INVALID_CONTENT_ORIGINS` — missing or tampered content origin classification (`original-imaging` / `reference-segmentation` / `initial-display-scene` / `prediction` / `manual-human-edit`)
- `INVALID_INITIAL_SCENE` — invalid or tampered `initial-display-scene.json`
- `UNEXPECTED_PACK_FILE` — extra untracked file injected into `ct/` or `seg/`

## Step 4: Run Unit Tests & Full Offline Alpha 1 E2E Verification

```powershell
# 1. Fast offline unit tests (build + verify + tamper detection)
node --test scripts/default-case-pack.test.mjs

# 2. Full zero-model offline Alpha 1 journey + offline restart 3-entry parity (CLI + SDK + Studio)
node scripts/verify-ms32-alpha1-offline-chromium.mjs
```
