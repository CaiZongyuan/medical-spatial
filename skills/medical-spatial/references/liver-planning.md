# Liver Remnant A/B Planning (`@medical-spatial/study-modules` / `liver.remnant-ab`)

Use Medical Spatial's on-demand specialty study module SDK (`@medical-spatial/study-modules`) and `medical module` CLI (`--json`) to compare two hepatic remnant strategies reproducibly across CLI, scripts, and Studio.

## Architecture & Guarantees

- **Pure headless SDK**: `@medical-spatial/study-modules` depends strictly on `@medical-spatial/contracts`, `@medical-spatial/spatial`, and `@medical-spatial/sdk` (zero React, zero Node built-ins, zero Core/Server internals).
- **Public Core operations only**: `liver.remnant-ab` composes Core's verified `segmentation.union`, `segmentation.intersect`, `spatial.splitByPlane`, `spatial.volume`, and `algorithm.submitResult` (`resultType: "derived-measurement"`, `measurementKind: "study-module-run"`).
- **Zero silent resampling**: Every referenced segmentation is verified against the pinned volume's `RegularGrid` (`frameId`, `dimensionsXYZ`, `voxelToWorld` within tolerance). Grid or frame mismatches fail closed with `422 SPATIAL_MISMATCH`.
- **No lesion overlap double-counting**: When multiple segments are bound to the `lesions` role, `liver.remnant-ab` unions them via `segmentation.union` *before* intersecting with Whole Liver or either plan's remnant. Overlapping lesion voxels are counted at most once.
- **Couinaud multi-segment support**: Binding multiple segments to `whole_liver` or a `reference-mask` plan (e.g., Couinaud `S2 + S3`) automatically unions them before intersecting with Whole Liver.
- **Exact signed A/B swap invariant**: Plan A and Plan B share the exact same symmetric specification (`LiverRemnantPlanSpec`: either `{ kind: "reference-mask", ... }` or `{ kind: "plane", ... }`). Every signed metric in `results.deltaBMinusA` equals `planB - planA` (with `-0` normalized to `0`), so running `(planB, planA)` flips the sign of every delta bit-for-bit (`delta_swapped === -delta_original`).
- **Immutable Core persistence & staleness detection**: Each run persists a `StudyModuleRunRecord` as an immutable Core `"derived-measurement"` artifact (portable across Core restarts and `.msproj.tar` exports, zero SQLite schema migration). Use `checkStaleness(record, currentHeads)` to detect `"revision-advanced"` (`@1 -> @2`), `"artifact-replaced"`, or `"missing"` bindings without mutating historical results.

## Role Definitions (`liver.remnant-ab`)

| Role ID | Required | Multi-Select | Behavior |
| --- | --- | --- | --- |
| `whole_liver` | Yes | Yes | Total liver parenchyma (unioned if >1 segment) |
| `reference_remnant` | When using `reference-mask` plan | Yes | Single reference remnant mask or Couinaud segments unioned before intersecting with `whole_liver` |
| `lesions` | No | Yes | Lesion/tumor segments unioned first to compute both gross remnant (`remnantVolumeMl`, `remnantFractionPct`) and lesion-free functional remnant (`functionalRemnantVolumeMl`, `functionalRemnantFractionPct`) |

## CLI Commands

### 1. List Registered Study Modules (Offline)

```bash
medical module list --json
```

### 2. Run `liver.remnant-ab` via Shorthand Flags

Compare Plan A (reference mask or Couinaud segments) against Plan B (patient-LPS resection plane):

```bash
medical module run liver.remnant-ab \
  --project <projectId> \
  --volume <volId>@<rev> \
  --segmentation <segId>@<rev> \
  --whole-liver whole-liver \
  --reference-remnant couinaud-s2,couinaud-s3 \
  --lesions tumor-1,tumor-2 \
  --origin "9.5,0,0" \
  --normal "-1,0,0" \
  --remnant-side positive \
  --idempotency-key liver-ab-run-1 \
  --json
```

### 3. Run via Structured JSON Spec & Verify A/B Swap Sign Flip

```bash
# Run with explicit symmetric Plan A & Plan B JSON specification
medical module run liver.remnant-ab \
  --project <projectId> \
  --input ./liver-plan-spec.json \
  --idempotency-key liver-ab-spec-1 \
  --json

# Swap Plan A and Plan B -> every signed deltaBMinusA value flips sign exactly
medical module run liver.remnant-ab \
  --project <projectId> \
  --input ./liver-plan-spec.json \
  --swap-ab \
  --idempotency-key liver-ba-spec-1 \
  --json
```

Minimal JSON spec structure (`--input` or `--spec-json`):

```json
{
  "volumeRef": { "id": "vol-1", "revision": 1 },
  "wholeLiver": { "segmentation": { "id": "seg-1", "revision": 1 }, "segmentIds": ["whole-liver"] },
  "lesions": { "segmentation": { "id": "seg-1", "revision": 1 }, "segmentIds": ["tumor-1", "tumor-2"] },
  "planA": {
    "kind": "reference-mask",
    "label": "Couinaud S2+S3",
    "segmentation": { "id": "seg-1", "revision": 1 },
    "segmentIds": ["couinaud-s2", "couinaud-s3"]
  },
  "planB": {
    "kind": "plane",
    "label": "LPS Resection Plane",
    "planeOriginLPS": [9.5, 0, 0],
    "planeNormalLPS": [-1, 0, 0],
    "remnantSide": "positive"
  }
}
```

### 4. Reload Persisted Runs & Check Revision Staleness

```bash
medical module runs --project <projectId> --module liver.remnant-ab --volume <volId> --json
```

In TypeScript / Studio, reload historical runs and check drift against live segmentation heads:

```ts
import {
  checkStaleness,
  listStudyModuleRuns,
} from "@medical-spatial/study-modules"

const runs = await listStudyModuleRuns(project, {
  moduleId: "liver.remnant-ab",
  volumeId: volumeRef.id,
})
const staleness = checkStaleness(runs[0], {
  [segRef.id]: latestSegRef,
})
// staleness.isStale === true when seg@1 -> seg@2; historical record remains immutable in Core.
```

> **Research-only scope**: Geometric and lesion-free remnant ratios reported by `liver.remnant-ab` are for research-only spatial quantification and do not constitute clinical resectability or physiological reserve advice.
