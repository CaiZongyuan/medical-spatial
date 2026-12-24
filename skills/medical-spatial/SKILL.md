---
name: medical-spatial
description: Headless medical image inspection, 2-point LPS quantitative measurement, bounded ROI segmentation editing, 4-pillar candidate verification, in-place spatial comment replies, Research Run auditing, and local stdio MCP bridging via the `medical` CLI. Use when handling a dispatched spatial comment (`ask` or `edit`), inspecting pinned CT/NIfTI volumes and segmentations without a GUI, performing reproducible LPS distance measurements, applying ROI-bounded draft edits for human review, recovering from Core conflict/verification errors, or replaying an archived Research Run.
---

Operate Medical Spatial Core headlessly through the `medical` CLI (`--json` on stdout, diagnostics on stderr) or the local stdio MCP bridge (`medical mcp serve`). Every command targets the local loopback Core service (`MS_SERVICE_URL=http://127.0.0.1:<port>`, `MS_TOKEN`, `MS_WORKSPACE_ID`, `MS_PROJECT_ID`).

## Authority & Boundaries

Core enforces every permission, spatial bound, revision CAS, and audit rule server-side; this skill is execution guidance only.

- **Local-only**: Connect strictly to the loopback Core service (`127.0.0.1` / `localhost`). Remote hosts fail closed (`DISALLOWED_REMOTE_HOST`, exit `3`). Keep patient/case data local.
- **Scoped grants**:
  - `intent="ask"` — read-only observation, raw intensity sampling, `spatial.inspectDistance`, and grounded `comment.reply` (`--no-change-needed`). Draft creation, mask mutation, and candidate/review attachments are blocked (`403 COMMENT_INTENT_WRITE_FORBIDDEN`).
  - `intent="edit"` — bounded draft creation, ROI-constrained edits on authorized segments only, 2-point LPS landmark/distance measurements (`annotation.createPoint`, `spatial.distance`), 4-pillar verification, `draft.submitReview`, and `comment.reply`. Voxels outside the authorized ROI or sibling segments fail closed (`403 STROKE_OUT_OF_ROI` / `SEGMENT_NOT_AUTHORIZED`).
- **Human review authority**: Submit candidates for review; leave adjudication (`review.approve`, `review.reject`, `review.setPolicy`) and compute approval (`exec.decideAuthorization`) strictly to authenticated human reviewers (`403 HUMAN_REVIEWER_REQUIRED`).
- **Deterministic retries**: Pass an explicit `--idempotency-key` on every write (`claim-delivery`, `run create`, `annotation create-point`, `spatial distance`, `draft create/stroke/contour/apply-patch/submit-review`, `comment reply`, `run complete/archive`). Reusing a key with identical input replays safely (`replayed: true`); reusing it with modified input fails (`409 IDEMPOTENCY_CONFLICT`).

## Headless Workflow Loop

Execute in order. Complete each step's checkable criterion before advancing.

### 1. Progressive 2-Stage Discovery (Avoid Full 1.14 MB Schema Dump)

Use lightweight Stage 1 discovery (~2–3 KB) to confirm authorized operation IDs, then Stage 2 `--input-only` schema inspection strictly for the operations you will invoke:

```bash
# Stage 1 for comment-grant-scoped agents (ask/edit tokens — note: workspace/project inspect return 403 for grant-scoped tokens!):
medical operations list --authorized --ids-only --json
medical operations list --authorized --summary --json

# Stage 1 for unscoped principals (~3 KB, includes project/job summaries + availableOperationIds):
medical workspace inspect --json
# Fallback for unscoped principals lacking workspace:read:
medical project inspect --json

# Stage 2: inspect compact input schema ONLY for operations you need
medical operations describe observation.bundle --input-only --json
medical operations describe annotation.applyStroke --input-only --json
```

> Avoid running bare `medical operations list --authorized --json` in an agent context—it includes every operation's full `inputJsonSchema` and `outputJsonSchema` (~1.14 MB).

For MCP-capable agents (Claude Code, Codex, or custom MCP hosts), start the local loopback stdio bridge instead of shelling out per command:

```bash
medical mcp serve
```

**Done when**: You have confirmed the live authorized operation IDs for your active token/grant (e.g., `draft.create`, `annotation.createPoint`, `spatial.distance` present for `edit`, absent for `ask`) and checked `--input-only` schemas for the specific operations you will call.

### 2. Claim Delivery, Inspect Context & Open Research Run

```bash
# Block/poll cleanly until a pending or claimed delivery exists for your session:
medical comment wait-delivery --session <sessionId> --timeout 30 --json
# Or list once:
medical comment list-deliveries --status pending --session <sessionId> --json

medical comment claim-delivery --delivery <deliveryId> --session <sessionId> --idempotency-key <k-claim> --json
medical comment inspect --comment <commentId> --json
medical run create --title "<short-task-title>" \
  --input-rev volume=<volId>@<rev> --input-rev segmentation=<segId>@<rev> \
  --comment <commentId> --delivery <deliveryId> --comment-grant <grantId> \
  --idempotency-key <k-run> --json
```

If resuming after a Core restart or reconnect, inspect existing progress instead of re-creating:

```bash
medical run inspect --run <runId> --json
medical run events --run <runId> --rest-list --after-seq <lastSeq> --json
```

**Done when**: `deliveryStatus` is `claimed` for your `sessionId`, `baselineStatus.isTargetStale` is checked (`false` before any edit), and you have an active `runId` pinned to the comment's exact `volume` and `target` revisions.

### 3. Observe Multi-Scale Evidence & Calibrated Intensities

Prefer one composite `observation.bundle` call (pins shared revisions, deduplicates items, and accounts frames/pixels to `runId`) combining low-resolution overview, adjacent-slice montage, native-resolution orthogonal ROI crops, raw HU sampling (`image.sample`, independent of W/L), and quantified segment stats (`spatial.volume`):

```bash
medical observation bundle \
  --volume <volId>@<rev> --segmentation <segId>@<rev> \
  --comment <commentId> --run <runId> \
  --items-json '[
    {"itemId":"ov","kind":"image.overview","plane":"axial"},
    {"itemId":"mtg","kind":"image.montage","plane":"axial","sliceIndices":[6,7,8,9,10],"columns":5,"rows":1},
    {"itemId":"crop-ax","kind":"image.crop","plane":"axial","sizePx":[12,12],"includeOrthogonalPlanes":true},
    {"itemId":"hu","kind":"image.sample","roiIjk":[13,18,8,13,8,9]},
    {"itemId":"vol","kind":"spatial.volume"}
  ]' --json
```

If `status` is `"partial"`, retain all succeeded items and re-invoke with `--fill-in-for <bundleId>` on the exact same pinned revisions. Use standalone `medical image sample --volume <vol@rev> --voxel x,y,z ... --json` when inspecting specific candidate voxel coordinates inside the ROI.

**Done when**: Every required evidence item succeeded (`status: "ok"`) on the pinned revision and your decision is grounded in native-resolution ROI observations and calibrated physical intensities (never solely a downsampled overview or missing frame).

### 4. Branch: Read-Only / Formal Measurement vs Bounded Edit

- **Branch A (`ask` grant, or `edit` grant where no defect is confirmed)**:
  Reply in-place with observation IDs and `--no-change-needed` (omit `--candidate` and `--review`), then skip to Step 6 to complete and archive the run:
  ```bash
  medical comment reply --comment <commentId> --delivery <deliveryId> --session <sessionId> \
    --comment-grant <grantId> --observations <obsId1,obsId2> --no-change-needed \
    --message "<grounded findings; no mask modification required>" \
    --idempotency-key <k-reply> --json
  ```
- **Branch B (`edit` grant with confirmed defect inside authorized ROI)**:
  Open an isolated draft from the pinned baseline, apply bounded edit(s) strictly inside the grant's `roiIjk` and `allowedSegments`, and verify the exact voxel diff. Prefer 1-call deterministic P1 spatial operators (`segmentation morphology`, `segmentation filter-islands`, `segmentation interpolate`, `segmentation region-grow`) over slice-by-slice brush strokes whenever fixing 3D margins/holes, removing stray islands, interpolating sparse key slices, or growing bounded HU regions:
  ```bash
  medical draft create --from <segId>@<rev> --comment-grant <grantId> --idempotency-key <k-draft> --json
  medical draft stroke --draft <draftId> --expected-head <segId>@<rev> --segment <segId> \
    --op paint --plane axial --slice <z> --points "<x1,y1,z1;x2,y2,z2>" --radius-mm <r> \
    --roi <x0,x1,y0,y1,z0,z1> --comment-grant <grantId> --idempotency-key <k-stroke> --json
  # Or 1-call ROI-bounded 3D operators on the same draft:
  medical segmentation morphology --draft <draftId> --expected-revision <rev> --segment <segId> \
    --op close --radius-mm 2.0 --comment-grant <grantId> --idempotency-key <k-morph> --json
  medical segmentation filter-islands --draft <draftId> --expected-revision <rev> --segment <segId> \
    --mode keep-largest --comment-grant <grantId> --idempotency-key <k-filter> --json
  medical history diff --from <segId>@<baseRev> --to <segId>@<candRev> --json
  ```
- **Branch C (`edit` grant requesting formal 2-point LPS distance measurement)**:
  Follow [`references/measurement.md`](references/measurement.md) to create pinned LPS landmarks (`annotation create-point`), compute reproducible physical distance (`spatial distance`), inspect (`spatial inspect-distance`), and link the measurement artifact in `comment reply`.

**Done when**: For Branch A, reply receipt is persisted with zero edits. For Branch B, new candidate revision `<segId>@<candRev>` is committed and `history diff` confirms changes match the intended segment and stay strictly inside the authorized ROI.

### 5. Run 4-Pillar Verification & Candidate Validation Before Submit (Branch B Only)

```bash
medical observation bundle --mode verification \
  --volume <volId>@<rev> --segmentation <segId>@<candRev> --baseline <segId>@<baseRev> \
  --draft <draftId> --comment <commentId> --run <runId> --json
medical review validate --candidate <segId>@<candRev> --draft <draftId> --json
```

All four pillars (`changeScope`, `spatialMapping`, `integrity`, `boundaryCheck`) must report `status: "ok"` (`verificationEvidence.status === "complete"` and `boundaryCheck.outOfRoiVoxelCount === 0`), and `review validate` must report `passed: true`. If the verification bundle is `"partial"`, fill only missing pillars via `--fill-in-for <bundleId> --verification-pillars <missing>`.

**Done when**: You hold both a complete `verificationId` and a passed `validationId` bound to the exact current candidate revision `<segId>@<candRev>`.

### 6. Submit Candidate, Reply In-Place & Archive Research Run

For Branch B, submit the verified candidate and link both `candidate` and `reviewId` in the comment reply:

```bash
medical draft submit-review --draft <draftId> --candidate <segId>@<candRev> \
  --validation <validationId> --verification-id <verificationId> --require-verification \
  --comment-grant <grantId> --note "<summary of bounded repair>" \
  --idempotency-key <k-submit> --json

medical comment reply --comment <commentId> --delivery <deliveryId> --session <sessionId> \
  --comment-grant <grantId> --candidate <segId>@<candRev> --review <reviewId> \
  --observations <obsId1,obsId2> --message "<summary of change, diff, and verificationId>" \
  --idempotency-key <k-reply> --json
```

For both branches, finalize and archive the Research Run (use `--status completed_no_changes` for Branch A read-only / no-modification runs, or `--status completed` for Branch B):

```bash
medical run complete --run <runId> --status completed \
  --reason "<concise outcome>" --idempotency-key <k-complete> --json
medical run archive --run <runId> --idempotency-key <k-archive> --json
```

If an unrecoverable failure occurs (e.g., stale baseline or unauthorized scope), record a diagnostic step (`medical run record-step --run <runId> --op <opId> --step-status failed --error-code <code> --error-message "<msg>"`), complete the run with `--status failed`, and archive it so human reviewers can inspect the exact failure trace.

**Done when**: `run.status` is terminal (`completed` or `failed`), an immutable archive manifest (`manifestRef`) exists, and human reviewers can inspect the candidate and comment reply independently.

## References

- Read [`references/commands.md`](references/commands.md) for exact CLI flags, compact discovery flags, `comment wait-delivery`, `mcp serve`, and full subcommand mappings (`project`, `nifti`, `spatial`, `algorithm`, `export`, `scene`, `exec`, `draft`, `review`, `run`).
- Read [`references/ai-models.md`](references/ai-models.md) for Core-governed specialized medical AI operations (`medical ai list-models | configure | prepare-weights | run`), composite dataset weights (including Dataset 591 `liver_lesions`), legal empty-prediction handling (`predictionStatus: "empty"`), GPU mutex, and human-only review boundaries.
- Read [`references/mri-external-algorithms.md`](references/mri-external-algorithms.md) for 3D structural MRI non-HU import & robust 2%–98% windowing, lossless `export.volumeNifti` / Python `download_nifti()`, license-isolated external FSL `BET` brain extraction, mixed-handedness `spatial.importFlirtRegistration` (`FLIRT -> LPS`), and Stage 4 4D fMRI/DWI guards.
- Read [`references/measurement.md`](references/measurement.md) for the formal 2-point patient-LPS measurement workflow (`annotation create-point` -> `spatial distance` -> `spatial inspect-distance` -> `comment reply` -> cross-entry verification).
- Read [`references/liver-planning.md`](references/liver-planning.md) for on-demand specialty study modules (`@medical-spatial/study-modules`, `medical module list`, `medical module run liver.remnant-ab --json`, lesion union deduplication, A/B swap sign-flip invariant, and staleness detection).
- Read [`references/error-recovery.md`](references/error-recovery.md) whenever any `medical` command exits non-zero (`2`–`7`), returns `"status": "partial"`, or fails with a Core error code or `details.reason`.
