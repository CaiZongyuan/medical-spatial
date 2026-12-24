# Specialized Medical AI Models (`medical ai` / Core `ai.*` Operations)

Use Medical Spatial Core's `ai.*` operations through the `medical ai` CLI (`--json`), TypeScript SDK (`client.ai.*`), or Python SDK (`client.ai.*`) to inspect specialized segmentation models, verify/prepare composite dataset weights, and submit Core-governed candidate segmentations.

## Authority & Boundaries

- **Candidate-only output**: `ai.runSegmentation` commits an immutable candidate segmentation via Core `algorithm.submitResult` (`derived-segmentation-set` by default) and NEVER approves or modifies `approvedHead`. Human clinicians must explicitly adopt to a draft (`draft.create`) or adjudicate (`review.approve` / `review.reject`).
- **Least-privilege child tokens**: AI workers receive strictly scoped short-lived tokens (`WORKSPACE_READ`, `WORKSPACE_WRITE`, `ARTIFACT_READ`, `ARTIFACT_WRITE`, `ASSET_READ`) and are rejected (`403`) from `review.approve`, `review.reject`, `workspace:admin`, `project:write`, `artifact:export`, `ai.configureModels`, `ai.prepareWeights`, and recursive `ai.runSegmentation`.
- **Zero local path leakage**: Workspace AI config (`ai_model_configs`) never stores or returns local filesystem paths (`atlasDir`/`weightsDir`). HTTP inference endpoints must use loopback (`127.0.0.1` / `localhost` / `::1`) or explicitly allowlisted hosts (`MS_AI_HTTP_ALLOWLIST`) with redirects forbidden (`redirect: "error"`).
- **Isolated GPU concurrency**: AI inference is governed by an isolated `GpuConcurrencyMutex` (`gpuConcurrencyLimit` `1..4`, default `1`) separated from the 2D interactive and spatial worker pools. CUDA OOM failures return structured `LIMIT_EXCEEDED` (`details.reason === "CUDA_OOM"`) with optional `--fallback-to-cpu` recovery.

## Model Catalog & Composite Weight Verification

| Model ID | Required Datasets (ALL verified) | License | Primary Use |
| --- | --- | --- | --- |
| `liver_vessels` | `Dataset008` | Apache-2.0 | Hepatic vessels + focal liver tumor |
| `liver_lesions` | `Dataset591` | Apache-2.0 | Dedicated high-sensitivity liver lesion detector (complements `008` misses / empty predictions) |
| `liver_fast` | `Dataset297 + Dataset008` | Apache-2.0 | Fast liver contour + vessels + tumor |
| `liver_segments` | `Dataset297 + Dataset008 + Dataset570` | Academic / Non-Commercial (`570`) | Full liver + Couinaud S1–S8 segments |
| `lung_nodules` | `Dataset913` | Apache-2.0 | Pulmonary nodules + lung parenchyma |
| `total_fast` | `Dataset297` | Apache-2.0 | Multi-organ thoraco-abdominal baseline |

> For deterministic zero-GPU smoke testing or CI verification, pass `--backend heuristic-smoke`.

## CLI Commands

```bash
# 1. Inspect models, composite dataset readiness, license tags & live GPU/VRAM
medical ai list-models --json

# 2. Persist sanitized workspace defaults in SQLite v12 ai_model_configs
medical ai configure \
  --default-model liver_lesions \
  --backend totalsegmentator \
  --device auto \
  --gpu-concurrency 1 \
  --idempotency-key k-ai-cfg-1 --json

# 3. Verify or download + SHA-256 hash all composite dataset weights (cancellable job)
medical ai prepare-weights --model liver_fast --verify-only --idempotency-key k-ai-prep-1 --json
medical ai prepare-weights --model liver_lesions --idempotency-key k-ai-dl-591 --json

# 4. Run Core-governed segmentation on a pinned volume (atomic derived-segmentation-set)
medical ai run \
  --volume <volId>@<rev> \
  --model liver_lesions \
  --device auto \
  --fallback-to-cpu \
  --idempotency-key k-ai-run-1 --json
```

## Legal Empty Predictions (`predictionStatus: "empty"`)

When a lesion detector finds zero voxels (e.g., normal liver or small lesion missed by `Dataset008`), `ai.runSegmentation` and `algorithm.submitResult` (`derived-segmentation-set`) succeed cleanly with:

- `predictionStatus: "empty"` (or `"partial-empty"` when some structures in a multi-segment model are empty)
- `empty: true, voxelCount: 0, bboxIjk: null` on each empty segment record
- Full `callerDeclared` + `coreMeasured` provenance persisted on the candidate revision

Recommended next steps when `predictionStatus === "empty"`:
1. Re-run with complementary `liver_lesions` (`Dataset 591`) on the same pinned volume.
2. Compare multiple candidate segmentations side-by-side / overlay in Studio (`+ 叠加对比`) or via `history.diff`.
3. Open a manual draft (`medical draft create --from <segId>@<rev>`) if clinician refinement is needed.
