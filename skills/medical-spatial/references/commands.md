# Medical Spatial CLI Command Reference

Every command below maps directly to `packages/cli/src/index.ts`. Pass `--json` on all agent invocations so stdout contains strictly parseable JSON (`{ ok, operationId, data, replayed?, receipt? }`) and stderr carries diagnostics only.

Common connection flags (or env vars):
- `--url <url>` (`MS_SERVICE_URL`) — loopback Core service URL (`http://127.0.0.1:<port>`)
- `--token <token>` (`MS_TOKEN`) — scoped Bearer token
- `--workspace <id>` (`MS_WORKSPACE_ID`) — workspace ID
- `--project <id>` (`MS_PROJECT_ID`) — project ID (overrides caller-local `--context-file`)
- `--help` / `medical <command> --help [--json]` — per-command help without contacting Core

## 1. Discovery & Context

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical health --json` | `health` | Verify Core, SQLite, and Python Spatial Worker health |
| `medical operations list --authorized --json` | `operations.list` | Filter to operations allowed for caller principal & active `commentGrantId` |
| `medical operations list --json` | `operations.list` | Full registered operation catalog |
| `medical operations describe <opId> --json` | `operations.describe` | Runtime input/output JSON Schema, permissions, idempotency |
| `medical workspace inspect --json` | `workspace.inspect` | Workspace metadata, authorized projects, active jobs (unscoped principals) |
| `medical project inspect --json` | `project.inspect` | Project metadata, entry scene, artifact catalog (unscoped principals) |
| `medical comment list-deliveries [--status pending] [--session <id>] [--intent ask\|edit] --json` | `comment.listDeliveries` | Discover deliveries assigned to your session or grant |
| `medical comment claim-delivery --delivery <id> --session <id> --idempotency-key <k> --json` | `comment.claimDelivery` | Atomic single-winner claim; same session re-claim returns canonical receipt |
| `medical comment inspect --comment <id> --json` | `comment.inspect` | Anchor geometry, grant ROI/segments, replies, live `baselineStatus` |
| `medical comment list [--volume <id>] [--target <id>] [--segment <id>] [--intent note\|ask\|edit] [--status open\|resolved] --json` | `comment.list` | List spatial comments in project |
| `medical comment relocate --comment <id> --json` | `comment.relocate` | Re-locate anchor on pinned volume & verify `voxelSetSha256` parity |
| `medical comment inspect-delivery --delivery <id> --json` | `comment.inspectDelivery` | Inspect delivery status, claim receipt, reassignment history, linked replies |

## 2. Multi-Scale & Composite Observation

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical observation bundle --volume <v@r> [--segmentation <s@r>] [--comment <id>] [--anchor-lps <x,y,z>] [--items-json <json>\|--items-file <f>] [--max-frames <n>] [--max-pixels <n>] [--max-bytes <n>] [--max-elapsed-ms <n>] [--fill-in-for <bundleId>] [--run <id>] --json` | `observation.bundle` | Read-only composite bundle on shared pinned revisions; supports `image.overview`, `image.montage`, `image.crop`, `image.slice`, `image.sample`, `segmentation.overlay`, `segmentation.inspect`, `spatial.volume`, `history.diff` |
| `medical image overview --volume <v@r> [--segmentation <s@r>] [--plane axial\|coronal\|sagittal] [--downsample <n>] [--stride <n>] [--run <id>] --json` | `image.overview` | Multi-scale overview + segment bounding boxes (not write-eligible alone) |
| `medical image montage --volume <v@r> [--segmentation <s@r>] --plane axial --slices <z1,z2,...> [--columns <n>] [--rows <n>] [--run <id>] --json` | `image.montage` | Ordered multi-slice grid with per-tile LPS mapping & missing-frame flags |
| `medical image crop --volume <v@r> --plane axial --anchor-lps <x,y,z> --size-px <w,h> [--orthogonal] [--run <id>] --json` | `image.crop` | Native-resolution ROI crop with optional 3-plane orthogonal views |
| `medical image slice --volume <v@r> --plane axial --index <z> [--ww <n>] [--wl <n>] [--run <id>] --json` | `image.slice` | Single orthogonal slice with exact LPS affine mapping |
| `medical image sample --volume <v@r> [--point-lps <x,y,z>] [--voxel <x,y,z>] [--roi <x0,x1,y0,y1,z0,z1>] [--run <id>] --json` | `image.sample` | Calibrated physical intensity (HU) independent of display W/L; repeatable `--point-lps` and `--voxel` |
| `medical segmentation inspect --segmentation <s@r> --json` | `segmentation.inspect` | Segment metadata, voxel counts, digests, overlap summary, `approvedHead` |
| `medical segmentation overlay --volume <v@r> --segmentation <s@r> --plane axial --index <z> [--segments <id1,id2>] [--opacity <0..1>] [--run <id>] --json` | `segmentation.overlay` | Lossless RGB volume + mask overlay PNG with LPS back-projection |

## 3. Quantified Spatial Statistics

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical observation bundle ... --items-json '[{"itemId":"vol","kind":"spatial.volume"}]' --json` | `observation.bundle` | Read-only volume stats (`voxelCount`, `volumeMm3`, `volumeMl`) allowed under both `ask` and `edit` grants |
| `medical spatial volume --segmentation <s@r> [--segment <id>] [--wait] --json` | `spatial.volume` | Async derived volume artifact (requires unscoped project write permission) |
| `medical segmentation components --segmentation <s@r> --segment <id> [--connectivity 6-face\|18-edge\|26-corner] [--min-voxels <n>] [--wait] --json` | `segmentation.components` | 3D connected component labeling (requires unscoped project write permission) |
| `medical spatial distance --definition point-to-point --point-a <x,y,z> --point-b <x,y,z> --frame-id <f> --json` | `spatial.distance` | Euclidean point-to-point or continuous surface-min distance (mm) |

## 4. Scoped Drafting, ROI-Bounded Editing & Diff

All mutation commands require an `edit` grant (or unscoped write principal) and an explicit `--idempotency-key`.

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical draft create --from <s@r> [--draft-id <id>] [--comment-grant <id>] --idempotency-key <k> --json` | `draft.create` | Opens independent draft pinned to baseline; never touches `approvedHead` |
| `medical draft inspect --draft <id> --json` | `draft.inspect` | Inspect current head, edit history, totals, receipts, `approvedHead` |
| `medical draft list [--artifact <segId>] [--status open\|submitted\|closed] --json` | `draft.list` | List drafts in project |
| `medical draft stroke --draft <id> --expected-head <s@r> --segment <segId> --op paint\|erase --plane axial\|coronal\|sagittal --slice <n> --points "<x,y,z;...>" --radius-mm <mm> [--roi <x0,x1,y0,y1,z0,z1>] [--expected-frame-id <f>] [--comment-grant <id>] --idempotency-key <k> --json` | `annotation.applyStroke` | Physical-mm stroke strictly validated against `roiIjk` & `allowedSegments`; returns auto-attached `verificationEvidence` |
| `medical draft contour --draft <id> --expected-head <s@r> --segment <segId> --action fill\|erase\|scissors-keep-inside\|scissors-cut-inside --plane axial --slice <n> --polygon "<x,y,z;...>" --normal <nx,ny,nz> [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `annotation.applyContour` | Closed coplanar vector contour with overlap or mutex policy |
| `medical draft apply-patch --draft <id> --expected-head <s@r> --segment <segId> --bbox <x0,x1,y0,y1,z0,z1> --before-sha256 <sha> --encoding rle-xor\|bitmap-xor --payload-b64 <b64> [--roi <x0,x1,y0,y1,z0,z1>] [--comment-grant <id>] --idempotency-key <k> --json` | `segmentation.applyPatch` | Local binary XOR patch with pre-value digest verification |
| `medical draft undo --draft <id> --expected-head <s@r> --idempotency-key <k> --json` | `draft.undo` | Auditable undo into a new child revision |
| `medical draft redo --draft <id> --expected-head <s@r> --idempotency-key <k> --json` | `draft.redo` | Branch-safe redo into a new child revision |
| `medical history diff --from <s@r1> --to <s@r2> --json` | `history.diff` | Exact per-segment voxel delta, volume delta, and changed slices |

## 5. Verification, Review Submission, Comment Reply & Research Runs

| CLI Command | Core Operation ID | Notes |
| --- | --- | --- |
| `medical observation bundle --mode verification --volume <v@r> --segmentation <cand@r> --baseline <base@r> --draft <id> [--comment <id>] [--fill-in-for <bundleId>] [--verification-pillars <p1,p2>] [--run <id>] --json` | `observation.bundle` | Generates/fills 4-pillar `verificationEvidence` (`changeScope`, `spatialMapping`, `integrity`, `boundaryCheck`) |
| `medical review validate --candidate <s@r> [--draft <id>] --json` | `review.validateCandidate` | Required independent spatial/CAS/mask-digest/pending-job validation report (`validationId`) |
| `medical draft submit-review --draft <id> --candidate <s@r> --validation <valId> --verification-id <verId> --require-verification [--comment-grant <id>] [--note <text>] --idempotency-key <k> --json` | `draft.submitReview` | Freezes candidate into immutable pending `ReviewRequest` (blocks `422` if incomplete, `409` if stale) |
| `medical comment reply --comment <id> --delivery <id> --session <id> --comment-grant <id> --message <text> [--candidate <s@r>] [--review <reviewId>] [--observations <o1,o2>] [--evidence-json <json>] [--no-change-needed] --idempotency-key <k> --json` | `comment.reply` | In-place auditable reply (`--candidate`/`--review` forbidden under `ask` grant) |
| `medical run create --title <t> --input-rev <role=id@rev> [--comment <id>] [--delivery <id>] [--comment-grant <id>] [--max-steps <n>] [--max-observations <n>] --idempotency-key <k> --json` | `run.create` | Pin Research Run inputs, comment binding, and budget |
| `medical run record-step --run <id> --op <opId> [--step-status succeeded\|failed\|cancelled] [--error-code <code>] [--error-message <msg>] [--review <id>] --idempotency-key <k> --json` | `run.recordStep` | Append monotonic step or diagnostic failure event |
| `medical run inspect --run <id> [--after-seq <n>] --json` | `run.inspect` | Authoritative run snapshot, events, linked reviews & jobs |
| `medical run events --run <id> --rest-list [--after-seq <n>] --json` | `run.listEvents` | Catch-up monotonic event list after disconnect/restart |
| `medical run complete --run <id> --status completed\|completed_no_changes\|partial_failure\|failed --reason <text> --idempotency-key <k> --json` | `run.complete` | Terminalize run (never mutates `approvedHead`) |
| `medical run archive --run <id> [--reason <text>] --idempotency-key <k> --json` | `run.archive` | Persist immutable archive manifest & retention pins |
| `medical run replay --run <id> --json` | `run.replay` | Strictly read-only replay (`0` medical writes, `0` code executions) |
