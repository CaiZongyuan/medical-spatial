# Formal 2-Point Patient-LPS Measurement Workflow

Use this reference whenever an agent or researcher needs a reproducible, cross-entry-verifiable physical distance measurement in Medical Spatial Core (CLI, TS/Python SDK, Studio, Native Viewer, or MCP).

## Spatial Invariants

- **Coordinate system**: Patient **LPS** (Left, Posterior, Superior) in **millimeters (`mm`)**.
  - When importing 3D Slicer world **RAS** coordinates `(x, y, z)`, apply parent transforms first, then negate the first two axes `(-x, -y, z)` and record `--local-point x,y,z --local-cs RAS` for provenance.
- **Voxel indexing**: Zero-based voxel centers (`[i, j, k]`). Always map slice pixels to LPS via Core's `voxelToWorld` affine—never estimate distance from display pixels or `SliceThickness`.
- **Fail-closed frame integrity**: Both endpoints must belong to the exact same registered `frameId`. Cross-frame measurements fail closed (`422 SPATIAL_MISMATCH`, exit `6`), and 2D-only stacks without a valid `RegularGrid` block 3D measurement (`MISSING_3D_GEOMETRY`).
- **Grant scoping**:
  - `intent="ask"`: may inspect existing measurements (`spatial.inspectDistance`) only.
  - `intent="edit"`: may create pinned landmarks (`annotation.createPoint`), compute formal measurements (`spatial.distance`), and inspect them (`spatial.inspectDistance`).

## Step-by-Step Workflow

### 1. Pin Two 3D Point Landmarks (`annotation.createPoint`)

Always anchor landmarks to a pinned `--reference <volId>@<rev>` (or `<segId>@<rev>`) so Core inherits the authoritative `frameId`, `dicomFrameOfReferenceUID`, and source content SHA-256 for staleness tracking:

```bash
medical annotation create-point \
  --label "Lesion_Margin_A" \
  --point-lps "12.5,-45.0,88.0" \
  --reference <volId>@<rev> \
  --idempotency-key <k-pt-a> \
  --json

medical annotation create-point \
  --label "Lesion_Margin_B" \
  --point-lps "17.5,-45.0,88.0" \
  --reference <volId>@<rev> \
  --idempotency-key <k-pt-b> \
  --json
```

Record the returned pinned references `<annA>@<revA>` and `<annB>@<revB>`.

### 2. Compute Reproducible Physical Distance (`spatial.distance`)

Prefer landmark references (`<annA>@<revA>`, `<annB>@<revB>`) over raw inline coordinates whenever traceability to a specific image/segmentation revision is required:

```bash
medical spatial distance \
  --definition point-to-point \
  --point-a <annA>@<revA> \
  --point-b <annB>@<revB> \
  --name "Lesion_Max_Diameter" \
  --idempotency-key <k-dist> \
  --json
```

- Wait completes by default (pass `--no-wait` to receive `202` with `jobId`).
- Add `--reject-stale` to fail closed (`409 REVISION_CONFLICT`) if an upstream volume/segmentation revision advanced since the landmarks were created.
- For continuous minimum surface distance between two reconstructed 3D surfaces:
  ```bash
  medical spatial distance \
    --definition surface-to-surface \
    --mesh-a <meshA>@<rev> \
    --mesh-b <meshB>@<rev> \
    --approximation-mode exact-continuous-triangle \
    --idempotency-key <k-surf-dist> \
    --json
  ```

Record the returned derived measurement reference `<measId>@<rev>`, `distanceMm`, `unit` (`"mm"`), `frameId`, `pointA`, and `pointB`.

### 3. Inspect & Verify Live Staleness (`spatial.inspectDistance`)

Before citing a measurement in a reply or after any upstream revision change, verify live provenance and `isHistorical` status:

```bash
medical spatial inspect-distance --measurement <measId>@<rev> --json
```

Confirm:
- `unit === "mm"` and `coordinateSystem === "LPS"`
- `frameId` matches the pinned volume's spatial frame
- `isHistorical` is `false` (or explicitly disclosed if computed against an earlier pinned revision)

### 4. Cite Measurement Evidence in Spatial Comment Reply (`comment.reply`)

Attach the measurement artifact ref via `--evidence-json` so human reviewers in Studio and external hosts can jump directly to the verified measurement:

```bash
medical comment reply \
  --comment <commentId> --delivery <deliveryId> --session <sessionId> \
  --comment-grant <grantId> \
  --observations <obsId1> \
  --evidence-json '[{"kind":"measurement","artifact":{"id":"<measId>","revision":1},"label":"Lesion_Max_Diameter (5.000000 mm)"}]' \
  --message "Measured 5.000000 mm between Lesion_Margin_A [12.5,-45.0,88.0] and Lesion_Margin_B [17.5,-45.0,88.0] on <volId>@<rev> (measurement <measId>@1)." \
  --idempotency-key <k-reply> \
  --json
```

### 5. Cross-Entry Verification Checklist

When verifying parity across CLI, TS SDK, Python SDK, Studio, and Native Viewer for the same `<measId>@<rev>`:

1. **Numeric parity**: `|distanceMm_entry - distanceMm_core| <= 1e-6 mm` across all entrypoints.
2. **Coordinate & provenance parity**: identical `pointA`, `pointB`, `unit: "mm"`, `frameId`, `sourceProvenance`, and `contentSha256`.
3. **Display invariance**: changing display window/level (W/L), zoom, pan, or active slice never alters the persisted measurement value or endpoints.
4. **Restart durability**: after restarting Core, `medical spatial inspect-distance --measurement <measId>@<rev> --json` returns byte-identical endpoints, distance, and provenance with zero recomputation writes.
